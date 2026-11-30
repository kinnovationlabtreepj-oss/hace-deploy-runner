import { z } from "zod";

export const sha = z.string().regex(/^[0-9a-f]{40}$/);

type Failure =
  | "denied"
  | "missing"
  | "conflict"
  | "resource_limit"
  | "invalid_source"
  | "unavailable";

export class SourceError extends Error {
  constructor(readonly code: Failure) {
    super(code);
  }
}

export const maxFileBytes = 512 * 1024;

export function pathSegments(path: string) {
  if (typeof path !== "string") throw new SourceError("invalid_source");
  if (path.length > 4096) throw new SourceError("resource_limit");
  const segments = path.split("/");
  if (segments.length > 32) throw new SourceError("resource_limit");
  if (
    path.includes("\0") || segments.some((p) => !p || p === "." || p === "..")
  ) {
    throw new SourceError("invalid_source");
  }
  return segments;
}

export interface GitReader {
  githubUserId: string;
  installationId: string;
  repoId: string;
  contents: "read" | "write" | "none";
  head(ref: string): Promise<{ repoId: string; ref: string; commit: string }>;
  // Verify ancestry against this pinned tip, including through merges.
  isAncestor(commit: string, tip: string): Promise<boolean>;
  // Resolve a regular file from the tree at the exact commit. No symlink,
  // submodule or download-URL following. Return original Git blob bytes.
  file(commit: string, path: string): Promise<{
    repoId: string;
    commit: string;
    path: string;
    blob: string;
    bytes: Uint8Array;
  }>;
}

export function validBranch(ref: string) {
  return typeof ref === "string" && ref.startsWith("refs/heads/") &&
    !ref.includes("..") && !ref.includes("@{") && !ref.endsWith(".") &&
    !Array.from(ref).some((c) =>
      c.charCodeAt(0) <= 32 || c.charCodeAt(0) === 127 || "~^:?*[\\".includes(c)
    ) &&
    ref.split("/").every((name) =>
      name && !name.startsWith(".") && !name.endsWith(".lock")
    );
}

export const isSha = (value: string) =>
  typeof value === "string" && /^[0-9a-f]{40}$/.test(value);

export async function gitObjectSha(type: "blob" | "tree", bytes: Uint8Array) {
  const prefix = new TextEncoder().encode(`${type} ${bytes.length}\0`);
  const object = new Uint8Array(prefix.length + bytes.length);
  object.set(prefix);
  object.set(bytes, prefix.length);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", object));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

export const gitBlobSha = (bytes: Uint8Array) => gitObjectSha("blob", bytes);

type Commit = { tree: string; parents: string[] };
export function directAdoption(
  base: string,
  head: string,
  candidate: Commit,
  adopted: Commit,
) {
  if (adopted.tree !== candidate.tree || adopted.parents[0] !== base) {
    return false;
  }
  // A single-parent squash/rebase is supported only when GitHub attributes it to
  // this PR and it contains exactly the candidate tree on the original base.
  return adopted.parents.length === 1 ||
    (adopted.parents.length === 2 && adopted.parents[1] === head);
}
