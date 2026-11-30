import { z } from "zod";
import { buildFiles, type DeploymentManifest, hashSource } from "./manifest.ts";
import { contentDisposition, decodeMultipart, maxParts } from "./multipart.ts";
import { type EdgeTarget, edgeTarget } from "./target.ts";

const metadataSchema = z.object({
  id: z.uuid(),
  slug: z.string(),
  status: z.string(),
  version: z.int().positive(),
  updated_at: z.int().nonnegative(),
  verify_jwt: z.boolean(),
  entrypoint_path: z.string().max(512),
  import_map: z.boolean().optional(),
  import_map_path: z.string().max(512).nullish(),
  ezbr_sha256: z.string().regex(/^(?:EZBR)?[a-f0-9]{64}$/),
});
type Metadata = z.infer<typeof metadataSchema>;
const reason = z.enum([
  "reader_unavailable",
  "forbidden",
  "missing",
  "rate_limited",
  "unavailable",
  "invalid_metadata",
  "unsupported_body",
  "changed",
]);
const pathForm = z.enum([
  "missing",
  "null",
  "empty",
  "non_string",
  "invalid",
  "function_relative",
  "relative_path",
  "absolute",
  "file_url",
]);
const metadataField = z.strictObject({
  form: pathForm,
  comparison: z.enum(["absent", "matched", "mismatch"]),
});
const fileResult = z.enum([
  "matched",
  "hash_mismatch",
  "not_seen",
  "duplicate",
]);
const partDiagnostic = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("metadata"),
    shape: z.enum(["empty", "null", "object", "invalid", "duplicate_keys"]),
    entrypoint: z.enum(["deno2", "legacy", "outer"]),
    deno2_entrypoint_path: metadataField,
    entrypoint_path: metadataField,
    import_map_path: metadataField,
  }),
  z.strictObject({
    kind: z.literal("file"),
    carrier: z.enum(["supabase_path", "filename_star", "filename", "none"]),
    supabase_path: pathForm,
    filename: pathForm,
    filename_star: pathForm,
    result: z.enum([
      "matched",
      "hash_mismatch",
      "duplicate",
      "path_conflict",
      "outside_root",
      "unexpected_file",
    ]),
    slot: z.int().nonnegative().max(9).optional(),
  }),
  z.strictObject({
    kind: z.literal("invalid"),
    check: z.enum(["headers", "disposition", "metadata_file_conflict"]),
  }),
]);
const diagnostic = z.strictObject({
  body_format: z.enum([
    "multipart_form_data",
    "multipart_mixed",
    "octet_stream",
    "other",
    "missing",
  ]),
  check: z.enum([
    "entrypoint_path",
    "verify_jwt",
    "import_map_path",
    "body_read",
    "body_format",
    "multipart",
    "multipart_metadata",
    "multipart_file_path",
    "multipart_file_set",
    "runtime_files",
    "import_map_file",
    "file_hashes",
  ]).optional(),
  deno_lock: z.enum(["present", "missing"]).optional(),
  multipart: z.strictObject({
    framing: z.enum(["boundary", "invalid", "limit", "complete"]),
    root_basis: z.enum(["entrypoint", "known_layout"]).optional(),
    file_root: z.enum(["none", "consistent", "mixed"]),
    parts: z.array(partDiagnostic).max(maxParts),
    expected_files: z.array(fileResult).max(10),
  }).optional(),
}).optional();
export const providerEvidence = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("unknown"), reason, diagnostic }),
  z.strictObject({
    status: z.literal("mismatch"),
    reason: z.enum(["settings", "files"]),
    version: z.int().positive(),
    function_id: z.uuid(),
    diagnostic,
  }),
  z.strictObject({
    status: z.literal("source_matched"),
    version: z.int().positive(),
    source_version: z.int().positive().optional(),
    function_id: z.uuid(),
    artifact: metadataSchema.shape.ezbr_sha256,
    build_files: z.enum(["matched", "incomplete"]),
    runtime_environment: z.literal("unconfirmed"),
    diagnostic,
  }),
]);
export type ProviderEvidence = z.infer<typeof providerEvidence>;
function fingerprint(value: unknown) {
  return hashSource(new TextEncoder().encode(JSON.stringify(value)));
}
export function sourceEvidenceFingerprint(
  { diagnostic: _, ...evidence }: ProviderEvidence,
) {
  return fingerprint(evidence);
}
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function read(response: Response, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) throw Error("missing response stream");
  const buffer = new Uint8Array(limit);
  let offset = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return buffer.subarray(0, offset);
      if (value.length > limit - offset) throw Error("response too large");
      buffer.set(value, offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function sourcePath(path: string): string {
  // Keep path bytes literal. URL parsing could hide traversal or encoded aliases.
  return path.startsWith("file:///") ? path.slice("file://".length) : path;
}

// Absolute source paths identify a placement of this Function. A settings
// change can advance the Management API version without replacing that placement.
function sourcePlacement(
  path: string,
  target: EdgeTarget,
  metadata: Metadata,
) {
  const directoryPrefix = "user_fn_" + target.project_ref + "_" + metadata.id +
    "_";
  const functionDir = "supabase/functions/" + target.slug + "/";
  const entrypoint = sourcePath(path);
  for (const root of ["source/", functionDir]) {
    if (entrypoint === root + "index.ts") {
      // Preserve relative layouts without claiming an observed placement version.
      return { root, deployment: directoryPrefix + metadata.version };
    }
  }
  const prefix = "/tmp/" + directoryPrefix;
  if (!entrypoint.startsWith(prefix)) return;
  const placement = entrypoint.slice(prefix.length).split("/", 1)[0];
  const source_version = Number(placement);
  if (
    !Number.isSafeInteger(source_version) || source_version < 1 ||
    source_version > metadata.version || String(source_version) !== placement
  ) return;
  const deployment = directoryPrefix + placement;
  const deployed = "/tmp/" + deployment + "/source/";
  const root = [deployed, deployed + functionDir].find((root) =>
    entrypoint === root + "index.ts"
  );
  if (root) return { root, deployment, source_version };
}

function bodyFormat(contentType: string) {
  switch (contentType.split(";", 1)[0].trim().toLowerCase()) {
    case "multipart/form-data":
      return "multipart_form_data";
    case "multipart/mixed":
      return "multipart_mixed";
    case "application/octet-stream":
      return "octet_stream";
    case "":
      return "missing";
    default:
      return "other";
  }
}

type PathForm = z.infer<typeof pathForm>;
type PartDiagnostic = z.infer<typeof partDiagnostic>;
type FileResult = z.infer<typeof fileResult>;
type Diagnostic = NonNullable<z.infer<typeof diagnostic>>;

function describePath(value: unknown): PathForm {
  if (value === undefined) return "missing";
  if (value === null) return "null";
  if (typeof value !== "string") return "non_string";
  if (value === "") return "empty";
  const path = sourcePath(value);
  if (
    value.length > 512 || !/^\/?[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*$/i.test(path) ||
    path.split("/").some((segment) => segment === "." || segment === "..")
  ) return "invalid";
  if (path !== value) return "file_url";
  if (path.startsWith("/")) return "absolute";
  return path.includes("/") ? "relative_path" : "function_relative";
}

function knownArchiveRoots(outerRoot: string) {
  // Retain the legacy representations anchored to the verified outer GET.
  const roots = ["", outerRoot];
  if (outerRoot.startsWith("/")) {
    const relative = outerRoot.slice(outerRoot.indexOf("/source/") + 1);
    roots.push(relative, relative.slice("source/".length));
  }
  return roots;
}

function relativeEntrypointRoot(
  path: unknown,
  target: EdgeTarget,
  deployment: string,
) {
  if (typeof path !== "string" || describePath(path) !== "relative_path") {
    return;
  }
  const segments = path.split("/");
  if (segments.pop() !== "index.ts") return;
  const lower = segments.map((segment) => segment.toLowerCase());
  const conflicts = segments.some((segment, i) => {
    if (lower[i].startsWith("user_fn_")) return segment !== deployment;
    if (lower[i] === "supabase" && lower[i + 1] === "functions") {
      return segments[i + 2] !== target.slug;
    }
    if (lower[i] === "projects" && lower[i + 2] === "functions") {
      return segments[i + 1] !== target.project_ref ||
        segments[i + 3] !== target.slug;
    }
    return false;
  });
  if (!conflicts) return path.slice(0, -"index.ts".length);
}

function comparePath(value: unknown, roots: readonly string[], name: string) {
  const form = describePath(value);
  const comparison = ["missing", "null", "empty"].includes(form)
    ? "absent"
    : typeof value === "string" &&
        roots.some((root) => sourcePath(value) === root + name)
    ? "matched"
    : "mismatch";
  return { form, comparison } as const;
}

function hasDuplicateKeys(json: string) {
  // JSON.parse has already validated the syntax. Scan top-level object keys
  // so an overwritten path declaration cannot be lost before comparison.
  const keys = new Set<string>();
  let depth = 0;
  for (const token of json.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]]/gs)) {
    const value = token[0];
    if (value === "{" || value === "[") depth++;
    if (value === "}" || value === "]") depth--;
    if (
      depth !== 1 || !value.startsWith('"') ||
      !/^\s*:/.test(json.slice(token.index + value.length))
    ) continue;
    const key = JSON.parse(value) as string;
    if (keys.has(key)) return true;
    keys.add(key);
  }
  return false;
}

function readArchiveMetadata(bytes: Uint8Array) {
  let fields: Record<string, unknown> = {};
  let shape: Extract<PartDiagnostic, { kind: "metadata" }>["shape"] = "invalid";
  if (bytes.length <= 16 * 1024) {
    try {
      const json = utf8.decode(bytes).trim();
      const parsed: unknown = json ? JSON.parse(json) : null;
      if (parsed === null) shape = json ? "null" : "empty";
      else if (typeof parsed === "object" && !Array.isArray(parsed)) {
        shape = hasDuplicateKeys(json) ? "duplicate_keys" : "object";
        fields = parsed as Record<string, unknown>;
      }
    } catch {
      // The fields of an unreadable metadata part remain unconfirmed.
    }
  }

  return { fields, shape };
}

function examineMetadata(
  { fields, shape }: ReturnType<typeof readArchiveMetadata>,
  roots: readonly string[],
  hasMap: boolean,
) {
  const deno2 = comparePath(fields.deno2_entrypoint_path, roots, "index.ts");
  const legacy = comparePath(fields.entrypoint_path, roots, "index.ts");
  const map = comparePath(
    fields.import_map_path,
    hasMap ? roots : [],
    "deno.json",
  );
  const entrypoint = typeof fields.deno2_entrypoint_path === "string" &&
      fields.deno2_entrypoint_path
    ? "deno2"
    : typeof fields.entrypoint_path === "string" && fields.entrypoint_path
    ? "legacy"
    : "outer";

  return {
    kind: "metadata",
    shape,
    entrypoint,
    deno2_entrypoint_path: deno2,
    entrypoint_path: legacy,
    import_map_path: map,
  } as const;
}

function locateFile(
  headers: Map<string, string>,
  disposition: ReturnType<typeof contentDisposition>,
) {
  const supabasePath = headers.get("supabase-path");
  const { filename, filenameStar, invalidFilenameStar } = disposition ?? {};
  const path = supabasePath || filenameStar || filename;
  const carrier = supabasePath
    ? "supabase_path"
    : filenameStar || invalidFilenameStar
    ? "filename_star"
    : filename
    ? "filename"
    : "none";
  const forms = {
    kind: "file",
    carrier,
    supabase_path: describePath(supabasePath),
    filename: describePath(filename),
    filename_star: invalidFilenameStar ? "invalid" : describePath(filenameStar),
  } as const;
  if (!path || describePath(path) === "invalid" || invalidFilenameStar) {
    return { ...forms, result: "outside_root" } as const;
  }

  const normalized = sourcePath(path);
  const split = normalized.lastIndexOf("/") + 1;
  const root = normalized.slice(0, split);
  const name = normalized.slice(split);
  if (
    [filenameStar, filename].some((alias) =>
      alias !== undefined && sourcePath(alias) !== normalized && alias !== name
    )
  ) return { ...forms, result: "path_conflict" } as const;
  return { ...forms, root, name } as const;
}

async function examineArchive(
  contentType: string,
  bytes: Uint8Array,
  { outerRoot, hasMap, target, deployment }: {
    outerRoot: string;
    hasMap: boolean;
    target: EdgeTarget;
    deployment: string;
  },
  manifest: DeploymentManifest,
) {
  const { framing, parts } = decodeMultipart(contentType, bytes);
  const archive = parts.map((part) => {
    const rawDisposition = part.headers?.get("content-disposition");
    const disposition = rawDisposition === undefined
      ? undefined
      : contentDisposition(rawDisposition);
    const metadata = disposition?.metadata &&
        !part.headers?.has("supabase-path") &&
        disposition.filename === undefined &&
        disposition.filenameStar === undefined &&
        !disposition.invalidFilenameStar
      ? readArchiveMetadata(part.bytes)
      : undefined;
    return { ...part, rawDisposition, disposition, metadata };
  });
  const declarations = archive.filter(({ disposition }) =>
    disposition?.metadata
  );
  const declared = declarations.length === 1
    ? declarations[0].metadata
    : undefined;
  const derived = declared?.shape === "object"
    ? relativeEntrypointRoot(
      declared.fields.deno2_entrypoint_path,
      target,
      deployment,
    )
    : undefined;
  const knownRoots = knownArchiveRoots(outerRoot);
  // A directory-qualified relative Deno 2 entrypoint fixes the file root.
  // File names alone cannot establish a new root or switch to a known one.
  const fileDirectories = derived === undefined ? knownRoots : [derived];
  const metadataDirectories =
    derived !== undefined && !knownRoots.includes(derived)
      ? [derived, "", outerRoot]
      : knownRoots;
  const names = Object.keys(manifest.files).sort();
  const expected_files = names.map((): FileResult => "not_seen");
  const diagnostics: PartDiagnostic[] = [];
  const fileRoots = new Set<string>();
  let invalidMetadata = false;
  let invalidPart = false;
  let invalidPath = false;
  let invalidFileSet = false;
  for (
    const { headers, bytes, rawDisposition, disposition, metadata } of archive
  ) {
    if (!headers) {
      diagnostics.push({ kind: "invalid", check: "headers" });
      invalidPart = true;
      continue;
    }
    if (rawDisposition !== undefined && !disposition) {
      diagnostics.push({ kind: "invalid", check: "disposition" });
      invalidPart = true;
      continue;
    }
    if (disposition?.metadata) {
      if (!metadata) {
        diagnostics.push({ kind: "invalid", check: "metadata_file_conflict" });
        invalidMetadata = true;
        invalidPath = true;
        continue;
      }
      const part = examineMetadata(metadata, metadataDirectories, hasMap);
      diagnostics.push(part);
      invalidMetadata ||= part.shape === "invalid" ||
        part.shape === "duplicate_keys" ||
        part.deno2_entrypoint_path.comparison === "mismatch" ||
        part.entrypoint_path.comparison === "mismatch" ||
        part.import_map_path.comparison === "mismatch";
      continue;
    }

    const file = locateFile(headers, disposition);
    if ("result" in file) {
      diagnostics.push(file);
      invalidPath = true;
      continue;
    }
    const { root, name, ...form } = file;
    fileRoots.add(root);
    if (!fileDirectories.includes(root)) {
      diagnostics.push({ ...form, result: "outside_root" });
      invalidPath = true;
      continue;
    }
    const slot = names.indexOf(name);
    if (slot < 0) {
      diagnostics.push({ ...form, result: "unexpected_file" });
      invalidFileSet = true;
      continue;
    }
    if (expected_files[slot] !== "not_seen") {
      expected_files[slot] = "duplicate";
      diagnostics.push({ ...form, slot, result: "duplicate" });
      invalidFileSet = true;
      continue;
    }
    const expected = manifest.files[name];
    const result = bytes.length === expected.bytes &&
        await hashSource(bytes) === expected.sha256
      ? "matched"
      : "hash_mismatch";
    expected_files[slot] = result;
    diagnostics.push({ ...form, slot, result });
  }
  const multipart: NonNullable<Diagnostic["multipart"]> = {
    framing,
    root_basis: derived === undefined ? "known_layout" : "entrypoint",
    file_root: fileRoots.size > 1
      ? "mixed"
      : fileRoots.size
      ? "consistent"
      : "none",
    parts: diagnostics,
    expected_files,
  };
  const lock = expected_files[names.indexOf("deno.lock")];
  const deno_lock: Diagnostic["deno_lock"] = lock && lock !== "not_seen"
    ? "present"
    : framing === "complete" && !invalidPart && !invalidPath &&
        fileRoots.size <= 1
    ? "missing"
    : undefined;

  let check: Diagnostic["check"];
  if (framing !== "complete" || invalidPart) check = "multipart";
  else if (invalidMetadata || declarations.length > 1) {
    check = "multipart_metadata";
  } else if (invalidPath || fileRoots.size > 1) check = "multipart_file_path";
  else if (invalidFileSet) check = "multipart_file_set";
  else if (
    names.some((name, slot) =>
      !buildFiles.some((file) => file === name) &&
      expected_files[slot] === "not_seen"
    )
  ) check = "runtime_files";
  else if (
    hasMap && expected_files[names.indexOf("deno.json")] === "not_seen"
  ) {
    check = "import_map_file";
  } else if (expected_files.includes("hash_mismatch")) check = "file_hashes";

  return {
    check,
    deno_lock,
    multipart,
    complete: expected_files.every((result) => result === "matched"),
  };
}

type ReadReason = z.infer<typeof reason>;
class ReadFailure extends Error {
  constructor(readonly reason: ReadReason) {
    super(reason);
  }
}

export const scopedPat = /^sbp_fc[A-Za-z0-9_-]{12,512}$/;

function functionReader(target: EdgeTarget, token: string, send: typeof fetch) {
  const base = "https://api.supabase.com/v1/projects/" + target.project_ref +
    "/functions";
  const request = (path: string, accept: string) =>
    send(base + path, {
      method: "GET",
      headers: { Authorization: "Bearer " + token, Accept: accept },
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
  async function get(body = false) {
    const response = await request(
      "/" + target.slug + (body ? "/body" : ""),
      body ? "multipart/form-data" : "application/json",
    );
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      throw new ReadFailure(
        [401, 403].includes(response.status)
          ? "forbidden"
          : response.status === 404
          ? "missing"
          : response.status === 429
          ? "rate_limited"
          : "unavailable",
      );
    }
    return response;
  }
  async function metadata(): Promise<Metadata> {
    try {
      const response = await get();
      const result = metadataSchema.parse(
        JSON.parse(utf8.decode(await read(response, 16 * 1024))),
      );
      if (result.slug !== target.slug || result.status !== "ACTIVE") {
        throw Error("target unavailable");
      }
      return result;
    } catch (error) {
      if (error instanceof ReadFailure) throw error;
      throw new ReadFailure(
        error instanceof TypeError || error instanceof DOMException
          ? "unavailable"
          : "invalid_metadata",
      );
    }
  }
  async function confirmAbsent() {
    const response = await request("", "application/json");
    if (response.status !== 200 || response.headers.has("link")) {
      await response.body?.cancel().catch(() => {});
      return false;
    }
    const functions = z.array(z.object({ slug: edgeTarget.shape.slug })).max(
      100,
    ).parse(
      JSON.parse(utf8.decode(await read(response, 64 * 1024))),
    );
    return !functions.some(({ slug }) => slug === target.slug);
  }
  return { get, metadata, confirmAbsent };
}

// Used to compare an explicitly approved pre-write version. Only a 404 from
// the metadata GET can indicate absence; a body-read failure is never absence.
export async function supabaseFunctionVersion(
  target: EdgeTarget,
  token: string,
  send: typeof fetch,
) {
  if (!edgeTarget.safeParse(target).success || !scopedPat.test(token)) {
    return { status: "unknown", reason: "forbidden" } as const;
  }
  const reader = functionReader(target, token, send);
  try {
    const { id, version, ezbr_sha256 } = await reader.metadata();
    return {
      status: "active",
      function_id: id,
      version,
      artifact: ezbr_sha256,
    } as const;
  } catch (error) {
    if (error instanceof ReadFailure && error.reason === "missing") {
      if (await reader.confirmAbsent().catch(() => false)) {
        return { status: "missing" } as const;
      }
      return { status: "unknown", reason: "unavailable" } as const;
    }
    return {
      status: "unknown",
      reason: error instanceof ReadFailure ? error.reason : "unavailable",
    } as const;
  }
}

// Library adapter only. The Edge entrypoint supplies no token source, and no
// MCP arguments, runtime configuration or persistence are defined for a PAT.
export function supabaseReader(
  bound: EdgeTarget,
  token: string,
  send: typeof fetch,
) {
  return async (
    target: EdgeTarget,
    manifest: DeploymentManifest,
  ): Promise<ProviderEvidence> => {
    const allowed = edgeTarget.safeParse(target).success;
    if (
      !allowed || target.project_ref !== bound.project_ref ||
      target.slug !== bound.slug ||
      !scopedPat.test(token)
    ) {
      return { status: "unknown", reason: "forbidden" };
    }
    const { get, metadata } = functionReader(target, token, send);
    try {
      const before = await metadata();
      const pinned = { version: before.version, function_id: before.id };
      const body = await get(true);
      const contentType = body.headers.get("content-type") ?? "";
      const body_format = bodyFormat(contentType);
      let bytes: Uint8Array;
      try {
        bytes = await read(body, 256 * 1024);
      } catch {
        return {
          status: "unknown",
          reason: "unsupported_body",
          diagnostic: { body_format, check: "body_read" },
        };
      }
      if (await fingerprint(before) !== await fingerprint(await metadata())) {
        return { status: "unknown", reason: "changed" };
      }
      const placement = sourcePlacement(before.entrypoint_path, target, before);
      const map = before.import_map_path && sourcePath(before.import_map_path);
      const settingsMismatch = (
        check: "entrypoint_path" | "verify_jwt" | "import_map_path",
      ): ProviderEvidence => ({
        ...pinned,
        status: "mismatch",
        reason: "settings",
        diagnostic: { body_format, check },
      });
      if (!placement) return settingsMismatch("entrypoint_path");
      const { root, deployment, source_version } = placement;
      if (before.verify_jwt !== manifest.verify_jwt) {
        return settingsMismatch("verify_jwt");
      }
      if ((map && map !== root + "deno.json") || (before.import_map && !map)) {
        return settingsMismatch("import_map_path");
      }
      if (
        body_format !== "multipart_form_data" &&
        body_format !== "multipart_mixed"
      ) {
        return {
          status: "unknown",
          reason: "unsupported_body",
          diagnostic: { body_format, check: "body_format" },
        };
      }
      const { check, deno_lock, multipart, complete } = await examineArchive(
        contentType,
        bytes,
        { outerRoot: root, hasMap: Boolean(map), target, deployment },
        manifest,
      );
      const diagnostic: Diagnostic = {
        body_format,
        ...(check && { check }),
        ...(deno_lock && { deno_lock }),
        multipart,
      };
      if (check === "file_hashes") {
        return { ...pinned, status: "mismatch", reason: "files", diagnostic };
      }
      if (check) {
        return { status: "unknown", reason: "unsupported_body", diagnostic };
      }
      return {
        ...pinned,
        status: "source_matched",
        ...(source_version !== undefined && { source_version }),
        artifact: before.ezbr_sha256,
        build_files: complete ? "matched" : "incomplete",
        runtime_environment: "unconfirmed",
        diagnostic,
      };
    } catch (error) {
      return {
        status: "unknown",
        reason: error instanceof ReadFailure ? error.reason : "unavailable",
      };
    }
  };
}

export const protectionEvidence = z.enum([
  "protected",
  "unexpected_access",
  "unknown",
]);

// An anonymous response can corroborate the authentication gate, not prove
// who is authorized or whether the target MCP works after signing in.
export async function probeSupabaseMcp(
  target: EdgeTarget,
  send: typeof fetch,
): Promise<z.infer<typeof protectionEvidence>> {
  if (!edgeTarget.safeParse(target).success) return "unknown";
  try {
    const response = await send(
      "https://" + target.project_ref + ".supabase.co/functions/v1/" +
        target.slug,
      {
        method: "POST",
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "initialize",
          id: 1,
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "HACE", version: "1" },
          },
        }),
      },
    );
    await response.body?.cancel().catch(() => {});
    return response.status === 401 || response.status === 403
      ? "protected"
      : response.ok
      ? "unexpected_access"
      : "unknown";
  } catch {
    return "unknown";
  }
}
