import { join } from "node:path";

export const packageManifest = "PACKAGE.sha256";
const runnerManifest = "runner/FILES.sha256";
const maxFiles = 64;
const maxFileBytes = 256 * 1024;
const hashPattern = /^[0-9a-f]{64}$/;
const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

export type Files = Map<string, Uint8Array>;

function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error(reason);
}

function safePath(path: string) {
  return /^[A-Za-z0-9._/-]{1,200}$/.test(path) &&
    path.split("/").every((part) =>
      part && part !== "." && part !== ".." &&
      !/^(?:\.git|\.env|\.ssh)(?:$|\.)/i.test(part) &&
      !/\.$/.test(part) &&
      !/^(?:aux|con|nul|prn|com[1-9]|lpt[1-9])(?:$|\.)/i.test(part)
    );
}

export async function sha256(bytes: Uint8Array) {
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes)),
    ),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

export function auditText(files: Files) {
  // The release still needs review. These checks reject common secret and
  // concrete endpoint formats without printing their values.
  const forbidden = [
    /github_pat_[A-Za-z0-9_]{16,}|\bgh[pousr]_[A-Za-z0-9]{16,}/i,
    /\bsbp_(?:fc_)?[A-Za-z0-9_-]{16,}|\bsb_secret_[A-Za-z0-9_-]{12,}/i,
    /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bsk_(?:live|test)_[A-Za-z0-9_-]{12,}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----|postgres(?:ql)?:\/\//i,
    /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
    /\b[a-z]{20}\.supabase\.co\b/i,
  ];
  for (const [path, data] of files) {
    check(safePath(path) && data.byteLength <= maxFileBytes, "invalid_file");
    const text = decoder.decode(data);
    check(
      !text.includes("\0") && !forbidden.some((pattern) => pattern.test(text)),
      "content_rejected",
    );
  }
}

export async function inventory(files: Files) {
  return encoder.encode((await Promise.all(
    [...files.keys()].sort().map(async (name) =>
      await sha256(files.get(name)!) + "  " + name + "\n"
    ),
  )).join(""));
}

function listed(data: Uint8Array, exclude: string) {
  const text = decoder.decode(data);
  check(text.endsWith("\n"), "invalid_manifest");
  const list = new Map<string, string>();
  const seen = new Set<string>();
  for (const line of text.slice(0, -1).split("\n")) {
    const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    check(match, "invalid_manifest");
    const [, hash, path] = match;
    const key = path.toLowerCase();
    check(
      safePath(path) && key !== exclude.toLowerCase() && !seen.has(key) &&
        list.size < maxFiles,
      "invalid_manifest",
    );
    seen.add(key);
    list.set(path, hash);
  }
  return list;
}

async function regular(root: string, path: string) {
  const file = join(root, path);
  const info = await Deno.lstat(file);
  check(
    info.isFile && !info.isSymlink && (info.nlink ?? 1) <= 1 &&
      info.size <= maxFileBytes,
    "invalid_file",
  );
  const bytes = await Deno.readFile(file);
  check(bytes.byteLength === info.size, "invalid_file");
  return bytes;
}

export async function verifyBundle(root: string, expected: string) {
  check(hashPattern.test(expected), "invalid_expected_hash");
  check((await Deno.lstat(root)).isDirectory, "invalid_directory");
  const manifest = await regular(root, packageManifest);
  check(await sha256(manifest) === expected, "manifest_mismatch");
  const list = listed(manifest, packageManifest);
  const directories = new Set<string>();
  for (const path of list.keys()) {
    const parts = path.split("/");
    while (parts.length > 1) {
      parts.pop();
      directories.add(parts.join("/"));
    }
  }
  const files: Files = new Map();
  async function visit(directory: string) {
    for await (const entry of Deno.readDir(join(root, directory))) {
      const path = directory ? directory + "/" + entry.name : entry.name;
      if (entry.isDirectory && directories.has(path)) {
        await visit(path);
      } else if (path !== packageManifest) {
        const expectedFile = list.get(path);
        check(entry.isFile && expectedFile, "unexpected_file");
        const bytes = await regular(root, path);
        check(await sha256(bytes) === expectedFile, "file_mismatch");
        files.set(path, bytes);
      }
    }
  }
  await visit("");
  check(files.size === list.size, "missing_file");
  auditText(files);
  const runner = files.get(runnerManifest);
  check(runner, "missing_runner");
  const runnerFiles = listed(runner, "FILES.sha256");
  const actualRunner = [...list.keys()].filter((p) =>
    p.startsWith("runner/") && p !== runnerManifest
  );
  check(
    runnerFiles.size > 0 && actualRunner.length === runnerFiles.size &&
      actualRunner.every((p) =>
        runnerFiles.get(p.slice("runner/".length)) === list.get(p)
      ),
    "runner_mismatch",
  );
  return { files, runnerSha: await sha256(runner), packageSha: expected };
}
