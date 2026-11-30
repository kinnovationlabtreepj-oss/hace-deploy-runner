const encode = new TextEncoder();
const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export const maxParts = 16;

// Read MIME parameters without collapsing duplicate names or decoding paths.
function parameters(value: string) {
  const fields = new Map<string, string>();
  const separator = value.indexOf(";");
  const type = (separator < 0 ? value : value.slice(0, separator)).trim()
    .toLowerCase();
  let tail = separator < 0 ? "" : value.slice(separator);
  while (tail) {
    const match =
      // deno-lint-ignore no-control-regex -- MIME parameters exclude control bytes.
      /^;[ \t]*([!#$%&'*+\-.^_`|~0-9a-z]+)[ \t]*=[ \t]*(?:"((?:[^"\\\x00-\x1f\x7f]|\\["\\])*)"|([!#$%&'*+\-.^_`|~0-9a-z]+))[ \t]*/i
        .exec(tail);
    if (!match) return;
    const key = match[1].toLowerCase();
    if (fields.has(key)) return;
    fields.set(key, match[2]?.replace(/\\(["\\])/g, "$1") ?? match[3]);
    tail = tail.slice(match[0].length);
  }
  return { type, fields };
}

export function contentDisposition(value: string) {
  const parsed = parameters(value);
  if (!parsed || !["form-data", "attachment"].includes(parsed.type)) return;
  const fields = parsed.fields;
  const extended = fields.get("filename*");
  let filenameStar;
  if (extended !== undefined) {
    const match =
      /^(utf-8|us-ascii)'[a-z0-9-]*'((?:%[0-9a-f]{2}|[!#$&+.^_`|~0-9a-z-])+)$/i
        .exec(extended);
    if (match) {
      try {
        const filename = decodeURIComponent(match[2]);
        if (
          match[1].toLowerCase() === "utf-8" || /^[\x20-\x7e]+$/.test(filename)
        ) {
          filenameStar = filename;
        }
      } catch {
        // A malformed extended filename cannot fall back to another header.
      }
    }
  }
  return {
    metadata: parsed.type === "form-data" && fields.get("name") === "metadata",
    filename: fields.get("filename"),
    filenameStar,
    invalidFilenameStar: extended !== undefined && filenameStar === undefined,
  };
}

function at(bytes: Uint8Array, needle: Uint8Array, offset: number) {
  return needle.every((byte, index) => bytes[offset + index] === byte);
}

function find(bytes: Uint8Array, needle: Uint8Array, start: number) {
  for (
    let i = bytes.indexOf(needle[0], start);
    i >= 0;
    i = bytes.indexOf(needle[0], i + 1)
  ) {
    if (at(bytes, needle, i)) return i;
  }
  return -1;
}

function readHeaders(bytes: Uint8Array) {
  if (bytes.length > 2048) return;
  try {
    const headers = new Map<string, string>();
    for (const line of decode.decode(bytes).split("\r\n")) {
      const field = /^([a-z-]+):[ \t]*([\t\x20-\x7e]*)$/i.exec(
        line,
      );
      const name = field?.[1].toLowerCase();
      // Transfer encodings and duplicate/ambiguous headers are unsupported.
      if (
        !field || !name || headers.has(name) ||
        !["content-type", "content-disposition", "supabase-path"].includes(name)
      ) {
        return;
      }
      headers.set(name, field[2].trim());
    }
    return headers;
  } catch {
    return;
  }
}

type Part = { headers?: Map<string, string>; bytes: Uint8Array };

// Frame bytes before decoding headers or metadata. Files remain byte slices.
export function decodeMultipart(contentType: string, bytes: Uint8Array) {
  const parts: Part[] = [];
  const boundary = parameters(contentType)?.fields.get("boundary");
  if (
    !boundary || !/^[-0-9a-z'()+_,./:=? ]{1,70}$/i.test(boundary) ||
    boundary.endsWith(" ")
  ) {
    return { framing: "boundary", parts } as const;
  }
  const marker = encode.encode("--" + boundary);
  const prefix = encode.encode("\r\n--" + boundary);
  const lineEnd = encode.encode("\r\n");
  const headerEnd = encode.encode("\r\n\r\n");
  const closing = encode.encode("--");
  if (!at(bytes, marker, 0)) return { framing: "invalid", parts } as const;
  let suffix = marker.length;
  while (at(bytes, lineEnd, suffix)) {
    if (parts.length === maxParts) return { framing: "limit", parts } as const;
    const start = suffix + lineEnd.length;
    let next = find(bytes, prefix, start);
    while (next >= 0) {
      suffix = next + prefix.length;
      const afterClose = suffix + closing.length;
      if (
        at(bytes, lineEnd, suffix) ||
        (at(bytes, closing, suffix) &&
          (afterClose === bytes.length || at(bytes, lineEnd, afterClose)))
      ) break;
      next = find(bytes, prefix, next + 1);
    }
    if (next < 0) return { framing: "invalid", parts } as const;

    const part = bytes.subarray(start, next);
    const split = find(part, headerEnd, 0);
    parts.push({
      headers: split < 0 ? undefined : readHeaders(part.subarray(0, split)),
      bytes: part.subarray(split < 0 ? part.length : split + headerEnd.length),
    });
  }
  const end = suffix + closing.length;
  const complete = at(bytes, closing, suffix) &&
    (end === bytes.length ||
      (end + lineEnd.length === bytes.length && at(bytes, lineEnd, end)));
  return { framing: complete ? "complete" : "invalid", parts } as const;
}
