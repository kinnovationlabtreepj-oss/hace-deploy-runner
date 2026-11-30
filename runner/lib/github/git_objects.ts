import { z } from "zod";
import {
  gitObjectSha,
  type GitReader,
  isSha,
  maxFileBytes,
  pathSegments,
  SourceError,
  validBranch,
} from "./git_primitives.ts";

const maxResponseBytes = 1024 * 1024;

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const objectId = z.object({ sha });
const refResult = z.object({
  ref: z.string(),
  object: z.object({ type: z.literal("commit"), sha }),
});
const commitResult = z.object({ sha, tree: objectId });
const treeResult = z.object({
  sha,
  truncated: z.literal(false),
  tree: z.preprocess(
    (entries) => {
      if (
        Array.isArray(entries) && entries.length > 4096
      ) throw new SourceError("resource_limit");
      return entries;
    },
    z.array(z.object({
      path: z.string(),
      type: z.string(),
      mode: z.string(),
      size: z.number().int().nonnegative().optional(),
      sha,
    })),
  ),
});
const blobResult = z.object({
  sha,
  size: z.number().int().nonnegative(),
  encoding: z.literal("base64"),
  content: z.string(),
});

// GET is supplied only by a trusted authorization adapter, bound to the
// verified repository and current short-lived credential. No host, redirects,
// credentials or provider-supplied URLs are accepted from source material.
type RepoGet = (relativePath: string) => Promise<Response>;
type Grant = Pick<
  GitReader,
  "githubUserId" | "installationId" | "repoId" | "contents"
>;

export async function githubJson(
  response: Response,
  expectedStatus = 200,
): Promise<unknown> {
  if (response.status !== expectedStatus) {
    await response.body?.cancel();
    if ([401, 403].includes(response.status)) throw new SourceError("denied");
    if (response.status === 404) throw new SourceError("missing");
    throw new SourceError("unavailable");
  }
  if (!response.body) throw new SourceError("invalid_source");
  if (Number(response.headers.get("content-length")) > maxResponseBytes) {
    await response.body.cancel();
    throw new SourceError("resource_limit");
  }
  // Count delivered bytes even for compressed, chunked or misreported bodies.
  // Leaving the loop early cancels the stream before parsing any JSON.
  let received = 0;
  let json = "";
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    received += chunk.byteLength;
    if (received > maxResponseBytes) throw new SourceError("resource_limit");
    json += decoder.decode(chunk, { stream: true });
  }
  let body: unknown;
  try {
    body = JSON.parse(json + decoder.decode());
  } catch {
    throw new SourceError("invalid_source");
  }
  return body;
}

type TreeEntry = z.infer<typeof treeResult>["tree"][number];
export interface TreeChange {
  path: string;
  before: string | null;
  after: string | null;
}

function treeMode(entry: TreeEntry) {
  if (entry.type === "tree" && entry.mode === "040000") return "40000";
  if (
    entry.type === "blob" && ["100644", "100755", "120000"].includes(entry.mode)
  ) {
    return entry.mode;
  }
  if (entry.type === "commit" && entry.mode === "160000") return entry.mode;
  throw new SourceError("invalid_source");
}

// Reconstruct the canonical tree object. A matching response SHA alone does
// not establish that the response includes every entry.
async function completeTree(oid: string, entries: TreeEntry[]) {
  const names = new Map<string, TreeEntry>();
  const encoder = new TextEncoder();
  const encoded = entries.map((entry) => {
    const name = entry.path;
    if (
      name.includes("/") || pathSegments(name).length !== 1 || names.has(name)
    ) throw new SourceError("invalid_source");
    names.set(name, entry);
    const mode = treeMode(entry);
    const prefix = encoder.encode(`${mode} ${name}\0`);
    const key = encoder.encode(name + (mode === "40000" ? "/" : "\0"));
    const hash = entry.sha.match(/../g)!.map((byte) => parseInt(byte, 16));
    return { prefix, key, hash };
  });
  encoded.sort((a, b) => {
    for (let i = 0; i < Math.min(a.key.length, b.key.length); i++) {
      if (a.key[i] !== b.key[i]) return a.key[i] - b.key[i];
    }
    return a.key.length - b.key.length;
  });
  const bytes = new Uint8Array(
    encoded.reduce((size, e) => size + e.prefix.length + e.hash.length, 0),
  );
  let offset = 0;
  for (const e of encoded) {
    bytes.set(e.prefix, offset);
    offset += e.prefix.length;
    bytes.set(e.hash, offset);
    offset += e.hash.length;
  }
  if (await gitObjectSha("tree", bytes) !== oid) {
    throw new SourceError("invalid_source");
  }
  return names;
}

export function githubGitReader(grant: Grant, get: RepoGet): GitReader & {
  entry(commit: string, path: string): Promise<TreeEntry | null>;
  directory(commit: string, path: string): Promise<TreeEntry[]>;
  diff(before: string, after: string): Promise<TreeChange[]>;
  releaseCommit(commit: string): Promise<{ tree: string; parents: string[] }>;
} {
  async function read<T>(route: string, schema: z.ZodType<T>) {
    const response = await get(route);
    const body = await githubJson(response);
    const result = schema.safeParse(body);
    if (!result.success) throw new SourceError("invalid_source");
    return result.data;
  }
  async function root(commit: string) {
    if (!isSha(commit)) throw new SourceError("invalid_source");
    const revision = await read("git/commits/" + commit, commitResult);
    if (revision.sha !== commit) throw new SourceError("invalid_source");
    return revision.tree.sha;
  }
  async function diff(before: string, after: string) {
    const changes: TreeChange[] = [];
    const cache = new Map<string, Promise<Map<string, TreeEntry>>>();
    let entries = 0;
    function load(oid: string | undefined) {
      if (!oid) return Promise.resolve(new Map<string, TreeEntry>());
      let pending = cache.get(oid);
      if (!pending) {
        if (cache.size >= 64) throw new SourceError("resource_limit");
        pending = (async () => {
          const tree = await read("git/trees/" + oid, treeResult);
          if (tree.sha !== oid) throw new SourceError("invalid_source");
          return await completeTree(oid, tree.tree);
        })();
        cache.set(oid, pending);
      }
      return pending;
    }
    async function walk(a?: string, b?: string, prefix = "", depth = 0) {
      if (a === b) return;
      if (depth > 12) throw new SourceError("resource_limit");
      const [old, next] = await Promise.all([load(a), load(b)]);
      entries += old.size + next.size;
      if (entries > 16384) throw new SourceError("resource_limit");
      const start = changes.length;
      for (const name of new Set([...old.keys(), ...next.keys()])) {
        const left = old.get(name), right = next.get(name);
        if (left?.sha === right?.sha && left?.mode === right?.mode) continue;
        const path = prefix + name;
        if (left?.type === "tree" || right?.type === "tree") {
          if (
            (left && left.type !== "tree") || (right && right.type !== "tree")
          ) throw new SourceError("denied");
          await walk(left?.sha, right?.sha, path + "/", depth + 1);
        } else {
          if (
            (left && left.mode !== "100644") ||
            (right && right.mode !== "100644")
          ) throw new SourceError("denied");
          if (changes.length >= 32) throw new SourceError("resource_limit");
          changes.push({
            path,
            before: left?.sha ?? null,
            after: right?.sha ?? null,
          });
        }
      }
      if (start === changes.length) throw new SourceError("invalid_source");
    }
    const [a, b] = await Promise.all([root(before), root(after)]);
    await walk(a, b);
    return changes;
  }
  // Only an absent name in a complete SHA-pinned tree proves nonexistence.
  // A missing response or an intermediate symlink is not an empty subtree.
  async function entry(
    commit: string,
    path: string,
  ): Promise<TreeEntry | null> {
    const names = pathSegments(path);
    let object = await root(commit);
    for (const [index, name] of names.entries()) {
      const tree = await read("git/trees/" + object, treeResult);
      if (tree.sha !== object) throw new SourceError("invalid_source");
      const found = tree.tree.filter((e) => e.path === name);
      if (!found.length) return null;
      if (found.length !== 1) throw new SourceError("invalid_source");
      const item = found[0];
      if (index === names.length - 1) return item;
      if (item.type !== "tree" || item.mode !== "040000") {
        throw new SourceError("invalid_source");
      }
      object = item.sha;
    }
    throw new SourceError("invalid_source");
  }
  return {
    ...grant,
    async directory(commit, path) {
      const item = await entry(commit, path);
      if (!item || item.type !== "tree" || item.mode !== "040000") {
        throw new SourceError("invalid_source");
      }
      const response = await read("git/trees/" + item.sha, treeResult);
      if (response.sha !== item.sha) throw new SourceError("invalid_source");
      return [...(await completeTree(item.sha, response.tree)).values()];
    },
    async releaseCommit(commit) {
      if (!isSha(commit)) throw new SourceError("invalid_source");
      const revision = await read(
        "git/commits/" + commit,
        commitResult.extend({
          parents: z.array(objectId).max(2),
        }),
      );
      if (revision.sha !== commit) throw new SourceError("invalid_source");
      return {
        tree: revision.tree.sha,
        parents: revision.parents.map((parent) => parent.sha),
      };
    },
    entry,
    diff,
    async head(ref) {
      if (!validBranch(ref)) throw new SourceError("invalid_source");
      const name = ref.slice("refs/".length).split("/").map(encodeURIComponent)
        .join("/");
      const result = await read("git/ref/" + name, refResult);
      return {
        repoId: grant.repoId,
        ref: result.ref,
        commit: result.object.sha,
      };
    },
    async isAncestor(commit, tip) {
      if (!isSha(commit) || !isSha(tip)) {
        throw new SourceError("invalid_source");
      }
      const comparison = await read(
        `compare/${commit}...${tip}`,
        z.object({
          base_commit: objectId,
          merge_base_commit: objectId,
          status: z.string(),
        }),
      );
      return comparison.base_commit.sha === commit &&
        comparison.merge_base_commit.sha === commit &&
        ["ahead", "identical"].includes(comparison.status);
    },
    async file(commit, path) {
      const item = await entry(commit, path);
      if (!item) throw new SourceError("missing");
      if (item.type !== "blob" || !["100644", "100755"].includes(item.mode)) {
        throw new SourceError("invalid_source");
      }
      if (item.size !== undefined && item.size > maxFileBytes) {
        throw new SourceError("resource_limit");
      }
      const object = item.sha;
      const blob = await read("git/blobs/" + object, blobResult);
      if (blob.sha !== object) throw new SourceError("invalid_source");
      if (blob.size > maxFileBytes) throw new SourceError("resource_limit");
      // GitHub wraps Base64 lines. Check the payload independently of size
      // before atob, including excess bytes in the last Base64 quartet.
      const encoded = blob.content.replace(/[ \t\n\r\f]/g, "");
      const symbols = encoded.replace(/={1,2}$/, "").length;
      if (Math.floor(symbols * 3 / 4) > maxFileBytes) {
        throw new SourceError("resource_limit");
      }
      let raw: string;
      try {
        raw = atob(encoded);
      } catch {
        throw new SourceError("invalid_source");
      }
      if (raw.length !== blob.size) throw new SourceError("invalid_source");
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < bytes.length; i++) bytes[i] = raw.charCodeAt(i);
      return { repoId: grant.repoId, commit, path, blob: object, bytes };
    },
  };
}
