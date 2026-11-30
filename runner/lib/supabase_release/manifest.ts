import { z } from "zod";
import type { githubGitReader } from "../github/git_objects.ts";
import { gitBlobSha, SourceError } from "../github/git_primitives.ts";
import { sha } from "../github/git_primitives.ts";
import {
  type ReleaseTargets,
  sourceDirectory,
  sourcePath,
  validFeatureSource,
} from "./target.ts";

export const configPath = "supabase/config.toml";
const testPath = "supabase_ci_test.ts";
export const buildFiles = ["deno.json", "deno.lock"] as const;
const maxFiles = 10;
const maxBytes = 32768;
const moduleName = z.string().regex(/^[a-z][a-z0-9_]{0,39}(?:\.feature)?\.ts$/);
const packageName = z.union([z.enum(buildFiles), moduleName]);
const migrationName = z.string().regex(/^\d{14}_[a-z][a-z0-9_]{0,59}\.sql$/);
export const migrationPath = z.templateLiteral([
  "supabase/migrations/",
  migrationName,
]);
export const migrationVersion = z.string().regex(/^\d{14}$/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const file = z.strictObject({
  blob: sha,
  sha256,
  bytes: z.int().nonnegative().max(maxBytes),
});
export const deploymentManifest = z.strictObject({
  commit: sha,
  tree: sha,
  management_commit: sha,
  source_directory: sourceDirectory,
  entrypoint: z.literal("index.ts"),
  verify_jwt: z.literal(false),
  dependencies: z.literal("relative_files_only"),
  files: z.record(packageName, file),
  config: file,
  test: file,
  migration: z.strictObject({
    path: migrationPath,
    version: migrationVersion,
    file,
  }).optional(),
});
export type DeploymentManifest = z.infer<typeof deploymentManifest>;
type Git = Pick<
  ReturnType<typeof githubGitReader>,
  "directory" | "file" | "entry" | "releaseCommit"
>;
type Entry = Awaited<ReturnType<Git["directory"]>>[number];

export async function hashSource(bytes: Uint8Array) {
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes)),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}
function invalid(): never {
  throw new SourceError("invalid_source");
}
function exactPaths(entries: Entry[], paths: readonly string[]) {
  return entries.length === paths.length &&
    paths.every((path) => entries.some((entry) => entry.path === path));
}

async function inputTree(git: Git, target: ReleaseTargets, commit: string) {
  const directory = sourcePath(target.source_slug);
  const [resolved, supabase, functions, source, test] = await Promise.all([
    git.releaseCommit(commit),
    git.directory(commit, "supabase"),
    git.directory(commit, "supabase/functions"),
    git.directory(commit, directory),
    git.entry(commit, testPath),
  ]);
  const hasMigration = supabase.some((entry) => entry.path === "migrations");
  if (
    !exactPaths(
      supabase,
      hasMigration
        ? ["config.toml", "functions", "migrations"]
        : ["config.toml", "functions"],
    ) ||
    !exactPaths(functions, [target.source_slug]) ||
    source.length < 4 || source.length > maxFiles ||
    source.some((entry) => !packageName.safeParse(entry.path).success) ||
    !["index.ts", ...buildFiles, target.feature_file].every((name) =>
      source.some((entry) => entry.path === name)
    ) ||
    source.some((entry) =>
      entry.path.endsWith(".feature.ts") && entry.path !== target.feature_file
    )
  ) invalid();
  const config = supabase.find((entry) => entry.path === "config.toml")!;
  const entries = new Map<string, Entry>([[configPath, config]]);
  if (!test) invalid();
  entries.set(testPath, test);
  for (const entry of source) entries.set(directory + "/" + entry.path, entry);
  let migration: z.infer<typeof migrationPath> | undefined;
  if (hasMigration) {
    const entriesInDirectory = await git.directory(
      commit,
      "supabase/migrations",
    );
    if (entriesInDirectory.length !== 1) invalid();
    const [entry] = entriesInDirectory;
    migration = migrationPath.parse("supabase/migrations/" + entry.path);
    entries.set(migration, entry);
  }
  if (
    [...entries.values()].some(({ mode, type }) =>
      mode !== "100644" || type !== "blob"
    )
  ) {
    invalid();
  }
  return { tree: resolved.tree, directory, entries, source, migration };
}

export async function readManifest(
  git: Git,
  revision: { repo_id: string; commit: string; tree: string },
  target: ReleaseTargets,
): Promise<DeploymentManifest> {
  const { commit, tree } = revision;
  const current = await inputTree(git, target, commit);
  const approved = commit === target.management_commit
    ? current
    : await inputTree(git, target, target.management_commit);
  const feature = current.directory + "/" + target.feature_file;
  if (
    current.tree !== tree || current.entries.size !== approved.entries.size ||
    [...current.entries].some(([path, entry]) =>
      !approved.entries.has(path) ||
      (path !== feature && approved.entries.get(path)?.sha !== entry.sha)
    )
  ) invalid();

  async function read(path: string) {
    const entry = current.entries.get(path)!;
    const value = await git.file(commit, path);
    if (
      value.repoId !== revision.repo_id || value.commit !== commit ||
      value.path !== path || value.blob !== entry.sha ||
      value.bytes.length > maxBytes ||
      await gitBlobSha(value.bytes) !== entry.sha
    ) invalid();
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(value.bytes);
    if (text.startsWith("version https://git-lfs.github.com/spec/v1\n")) {
      invalid();
    }
    if (path === feature && !validFeatureSource(text)) invalid();
    if (
      path === configPath &&
      text !==
        `project_id = "${target.source_slug}"\n\n[db.seed]\nenabled = false\n`
    ) invalid();
    if (
      path === current.directory + "/deno.json" ||
      path === current.directory + "/deno.lock"
    ) {
      const schema = path.endsWith("deno.json")
        ? z.strictObject({
          lock: z.strictObject({ path: z.literal("./deno.lock") }),
        })
        : z.strictObject({ version: z.literal("5") });
      if (!schema.safeParse(JSON.parse(text)).success) invalid();
    }
    return {
      blob: entry.sha,
      sha256: await hashSource(value.bytes),
      bytes: value.bytes.length,
    };
  }
  const [config, test, migration, files] = await Promise.all([
    read(configPath),
    read(testPath),
    current.migration && read(current.migration),
    Promise.all(
      current.source.map(async ({ path }) =>
        [path, await read(current.directory + "/" + path)] as const
      ),
    ),
  ]);
  if (
    [
      config,
      test,
      ...(migration ? [migration] : []),
      ...files.map(([, value]) => value),
    ]
      .reduce((total, value) => total + value.bytes, 0) > 128 * 1024
  ) invalid();

  return deploymentManifest.parse({
    commit,
    tree,
    management_commit: target.management_commit,
    source_directory: current.directory,
    entrypoint: "index.ts",
    verify_jwt: false,
    dependencies: "relative_files_only",
    config,
    test,
    migration: current.migration && {
      path: current.migration,
      version:
        current.migration.slice("supabase/migrations/".length).split("_")[0],
      file: migration,
    },
    files: Object.fromEntries(files),
  });
}

export async function verifyReleaseRegistration(
  git: Git & Pick<ReturnType<typeof githubGitReader>, "head" | "isAncestor">,
  repo: string,
  ref: string,
  commit: string,
  target: ReleaseTargets,
) {
  if (
    ref !== "refs/heads/main" ||
    (target.management_commit !== commit &&
      !await git.isAncestor(target.management_commit, commit))
  ) throw new SourceError("denied");
  const tree = (await git.releaseCommit(commit)).tree;
  await readManifest(git, { repo_id: repo, commit, tree }, target);
  const checked = await git.head(ref);
  if (
    checked.ref !== ref || checked.repoId !== repo || checked.commit !== commit
  ) {
    throw new SourceError("conflict");
  }
}
