import { z } from "zod";
import {
  directAdoption,
  sha,
  SourceError,
  validBranch,
} from "../lib/github/git_primitives.ts";
import { id } from "../lib/github/ci_result.ts";
import {
  inspectRun,
  listRuns,
  run,
} from "../lib/github/ci_evidence.ts";
import {
  githubGitReader,
  githubJson,
} from "../lib/github/git_objects.ts";
import {
  configPath,
  deploymentManifest,
  hashSource,
  readManifest,
} from "../lib/supabase_release/manifest.ts";
import {
  edgeTarget,
  environment,
  releaseTargets,
  sourcePath,
} from "../lib/supabase_release/target.ts";

const repositoryName = z.string().regex(
  /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/,
)
  .refine((name) => ![".", ".."].includes(name.split("/")[1]));
const repository = z.strictObject({ name: repositoryName, id });
export const workflowFile = ".github/workflows/aplus.yml";
export const callerFile = ".github/workflows/aplus-dispatch.yml";
const ciFile = ".github/workflows/hace-ci.yml";
const main = "refs/heads/main";
export const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const settingsSchema = z.strictObject({
  version: z.literal(1),
  caller: repository,
  operator_id: id,
  source: repository,
  targets: releaseTargets,
  candidate_prefix: z.string().max(64).refine((prefix) =>
    prefix.endsWith("/") && validBranch("refs/heads/" + prefix + "candidate")
  ),
  ci: z.strictObject({
    workflow_id: id,
    workflow_blob: sha,
    workflows_tree: sha,
  }),
  runner_sha256: sha256,
  common: z.strictObject({ repository: repositoryName, workflow_sha: sha })
    .optional(),
}).refine(({ caller, source }) =>
  caller.id !== source.id &&
  caller.name.toLowerCase() !== source.name.toLowerCase()
);
export type Settings = z.infer<typeof settingsSchema>;

const previous = z.union([
  z.literal("absent"),
  z.templateLiteral([
    z.uuid(),
    ":",
    id,
    ":",
    z.string().regex(/^(?:EZBR)?[a-f0-9]{64}$/),
  ]),
]);
export const requestSchema = z.strictObject({
  operation: z.enum(["deploy", "verify"]),
  environment,
  candidate_sha: sha,
  base_sha: sha,
  pull_number: id,
  ci_run: id,
  ci_job: id,
  ci_attempt: id,
  previous: z.string().max(140).default(""),
}).refine((r) =>
  r.candidate_sha !== r.base_sha &&
  (r.operation === "deploy"
    ? previous.safeParse(r.previous).success
    : r.previous === "")
);
export type Request = z.infer<typeof requestSchema>;

const contextSchema = z.strictObject({
  caller_sha: sha,
  workflow_repo: repositoryName,
  workflow_sha: sha,
  runner_sha256: sha256,
  run_id: id,
  slot: environment,
});
export type Context = z.infer<typeof contextSchema>;

export function authorize(
  settings: Settings,
  env: (name: string) => string | undefined,
): Context {
  const slot = environment.safeParse(env("AP_SLOT"));
  if (!slot.success || slot.data !== env("AP_ENVIRONMENT")) {
    throw new Stop("authorization");
  }
  const context = contextSchema.parse({
    caller_sha: env("GITHUB_SHA"),
    workflow_repo: env("AP_WORKFLOW_REPO"),
    workflow_sha: env("AP_WORKFLOW_SHA"),
    runner_sha256: env("AP_RUNNER_SHA256"),
    run_id: env("GITHUB_RUN_ID"),
    slot: slot.data,
  });
  const local = env("AP_MODE") === "local";
  const originMatches = local
    ? context.workflow_repo === settings.caller.name &&
      context.workflow_sha === context.caller_sha
    : env("AP_MODE") === "common" &&
      context.workflow_repo === settings.common?.repository &&
      context.workflow_sha === settings.common?.workflow_sha;
  if (
    !originMatches ||
    context.runner_sha256 !== settings.runner_sha256 ||
    env("GITHUB_EVENT_NAME") !== "workflow_dispatch" ||
    env("AP_PRIVATE") !== "true" ||
    env("GITHUB_REPOSITORY") !== settings.caller.name ||
    env("GITHUB_REPOSITORY_ID") !== settings.caller.id ||
    env("GITHUB_REF") !== main ||
    env("GITHUB_WORKFLOW_REF") !==
      settings.caller.name + "/" + callerFile + "@" + main ||
    env("GITHUB_WORKFLOW_SHA") !== context.caller_sha ||
    env("AP_WORKFLOW_PATH") !== workflowFile ||
    env("GITHUB_RUN_ATTEMPT") !== "1" ||
    env("GITHUB_ACTOR_ID") !== settings.operator_id ||
    !env("GITHUB_ACTOR") ||
    env("GITHUB_ACTOR") !== env("GITHUB_TRIGGERING_ACTOR")
  ) throw new Stop("authorization");
  return context;
}

type RecheckRoute =
  | "repository"
  | "pull_request"
  | "main_ref"
  | "candidate_ref";
type ConflictField =
  | "repository"
  | "pull_number"
  | "pull_state"
  | "pull_merged"
  | "pull_base_repository"
  | "pull_base_ref"
  | "pull_head_repository"
  | "pull_head_ref"
  | "pull_head_sha"
  | "merge_commit"
  | "main_ref"
  | "main_sha"
  | "candidate_ref"
  | "candidate_sha";
type RecheckDiagnostic =
  & { phase: "final_recheck" }
  & (
    | { changed: ConflictField[] }
    | {
      route: RecheckRoute;
      reason: "http" | "timeout" | "transport" | "invalid_response";
      status?: number;
    }
  );

export class Stop extends Error {
  constructor(
    readonly code:
      | "authorization"
      | "input"
      | "source"
      | "ci"
      | "conflict"
      | "recheck_unconfirmed"
      | "plan"
      | "staging"
      | "previous_version"
      | "readback",
    readonly diagnostic?: RecheckDiagnostic,
  ) {
    super(code);
  }
}

export const planSchema = z.strictObject({
  context: contextSchema,
  request: requestSchema,
  settings_sha256: sha256,
  branch: z.string().max(180),
  target: edgeTarget,
  manifest: deploymentManifest,
});
export type Plan = z.infer<typeof planSchema>;

export async function digest(value: unknown) {
  return await hashSource(new TextEncoder().encode(JSON.stringify(value)));
}

export async function approve(
  settings: Settings,
  request: Request,
  context: Context,
  token: string,
  send: typeof fetch = fetch,
) {
  if (
    request.environment !== context.slot ||
    !/^github_pat_[A-Za-z0-9_]{12,512}$/.test(token)
  ) {
    throw new Stop("authorization");
  }
  const root = new URL("https://api.github.com/repos/" + settings.source.name);
  async function get(route = "", signal = AbortSignal.timeout(8000)) {
    const url = new URL(root.href + (route ? "/" + route : ""));
    if (
      url.origin !== root.origin || url.hash ||
      (url.pathname !== root.pathname &&
        !url.pathname.startsWith(root.pathname + "/"))
    ) throw new Stop("source");
    return await send(url, {
      method: "GET",
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      signal,
    });
  }
  const grant = {
    repoId: settings.source.id,
    githubUserId: "",
    installationId: "",
    contents: "read" as const,
  };
  const git = githubGitReader(grant, get);
  const repo = z.object({
    id: z.number().int().positive(),
    full_name: repositoryName,
    private: z.boolean(),
    default_branch: z.string(),
  });
  const sameRepository = (r: z.infer<typeof repo>) =>
    String(r.id) === settings.source.id &&
    r.full_name === settings.source.name &&
    r.private && r.default_branch === "main";
  const prSchema = z.object({
    number: z.number().int().positive(),
    state: z.enum(["open", "closed"]),
    merged: z.boolean(),
    merge_commit_sha: sha.nullable(),
    base: z.object({ ref: z.string(), repo }),
    head: z.object({
      ref: z.string().max(169),
      sha,
      repo,
    }),
  });
  type Get = (path: string) => Promise<Response>;
  type Read<T> = (get: Get) => Promise<T>;
  const readOnce = <T>(_route: RecheckRoute, read: Read<T>) => read(get);
  async function readAgain<T>(route: RecheckRoute, read: Read<T>) {
    const signal = AbortSignal.timeout(8000);
    let status: number | undefined;
    try {
      return await read(async (path) => {
        const response = await get(path, signal);
        status = response.status;
        return response;
      });
    } catch (error) {
      const reason = status !== undefined && status !== 200
        ? "http"
        : signal.aborted ||
            (error instanceof DOMException && error.name === "TimeoutError")
        ? "timeout"
        : error instanceof SourceError || error instanceof z.ZodError
        ? "invalid_response"
        : "transport";
      throw new Stop("recheck_unconfirmed", {
        phase: "final_recheck",
        route,
        reason,
        status,
      });
    }
  }
  async function inspect(observe = readOnce) {
    const [repository, pr, head] = await Promise.all([
      observe(
        "repository",
        (read) => read("").then(githubJson).then(repo.parse),
      ),
      observe(
        "pull_request",
        (read) =>
          read("pulls/" + request.pull_number).then(githubJson).then(
            prSchema.parse,
          ),
      ),
      observe("main_ref", (read) => githubGitReader(grant, read).head(main)),
    ]);
    return { repository, pr, head };
  }
  function requireUnchanged(checks: ReadonlyArray<[ConflictField, boolean]>) {
    const changed = checks.filter(([, matches]) => !matches).map(([field]) =>
      field
    );
    if (changed.length) {
      throw new Stop("conflict", { phase: "final_recheck", changed });
    }
  }
  let plan: Plan;
  const collected = new Map<string, Uint8Array>();
  try {
    const start = await inspect();
    const { pr, head, repository } = start;
    const adopted = request.environment === "use";
    const branch = "refs/heads/" + pr.head.ref;
    if (
      !sameRepository(repository) || !sameRepository(pr.base.repo) ||
      !sameRepository(pr.head.repo) ||
      pr.number !== Number(request.pull_number) ||
      pr.base.ref !== "main" || pr.head.sha !== request.candidate_sha ||
      head.ref !== main || !pr.head.ref.startsWith(settings.candidate_prefix) ||
      !validBranch(branch)
    ) throw new Stop("source");
    const [candidate, management, ancestor] = await Promise.all([
      git.releaseCommit(request.candidate_sha),
      request.base_sha === settings.targets.management_commit ||
      git.isAncestor(settings.targets.management_commit, request.base_sha),
      git.isAncestor(request.base_sha, request.candidate_sha),
    ]);
    if (!management || !ancestor) throw new Stop("source");
    const commit = adopted ? pr.merge_commit_sha : request.candidate_sha;
    if (!commit) throw new Stop("source");
    if (adopted) {
      if (
        pr.state !== "closed" || !pr.merged || head.commit !== commit ||
        !directAdoption(
          request.base_sha,
          request.candidate_sha,
          candidate,
          await git.releaseCommit(commit),
        )
      ) throw new Stop("source");
    } else if (
      pr.state !== "open" || pr.merged || head.commit !== request.base_sha
    ) throw new Stop("source");
    if (!adopted) {
      const seen = await git.head(branch);
      if (seen.ref !== branch || seen.commit !== request.candidate_sha) {
        throw new Stop("source");
      }
    }
    const diff = await git.diff(request.base_sha, request.candidate_sha);
    const path = sourcePath(settings.targets.source_slug) + "/" +
      settings.targets.feature_file;
    if (
      diff.length !== 1 || diff[0].path !== path || !diff[0].before ||
      !diff[0].after
    ) {
      throw new Stop("source");
    }
    const manifest = await readManifest(
      {
        ...git,
        async file(oid, path) {
          const file = await git.file(oid, path);
          collected.set(path, file.bytes);
          return file;
        },
      },
      { repo_id: settings.source.id, commit, tree: candidate.tree },
      settings.targets,
    );
    await approveCI(
      settings,
      request,
      commit,
      adopted ? "main" : pr.head.ref,
      git,
      get,
    );
    const current = await inspect(readAgain);
    requireUnchanged([
      ["repository", sameRepository(current.repository)],
      ["pull_number", current.pr.number === pr.number],
      ["pull_state", current.pr.state === pr.state],
      ["pull_merged", current.pr.merged === pr.merged],
      ["pull_base_repository", sameRepository(current.pr.base.repo)],
      ["pull_base_ref", current.pr.base.ref === pr.base.ref],
      ["pull_head_repository", sameRepository(current.pr.head.repo)],
      ["pull_head_ref", current.pr.head.ref === pr.head.ref],
      ["pull_head_sha", current.pr.head.sha === pr.head.sha],
      // GitHub computes a temporary test-merge SHA for an open PR.
      // Only use binds to an actual merged revision, already verified above.
      ["merge_commit", !adopted || current.pr.merge_commit_sha === commit],
      ["main_ref", current.head.ref === head.ref],
      ["main_sha", current.head.commit === head.commit],
    ]);
    if (!adopted) {
      const seen = await readAgain(
        "candidate_ref",
        (read) => githubGitReader(grant, read).head(branch),
      );
      requireUnchanged([
        ["candidate_ref", seen.ref === branch],
        ["candidate_sha", seen.commit === request.candidate_sha],
      ]);
    }
    plan = planSchema.parse({
      context,
      request,
      branch: pr.head.ref,
      target: settings.targets[request.environment],
      manifest,
      settings_sha256: await digest(settings),
    });
  } catch (error) {
    if (error instanceof Stop) throw error;
    throw new Stop("source");
  }
  const files = new Map([[configPath, collected.get(configPath)!]]);
  for (const name of Object.keys(plan.manifest.files)) {
    files.set(
      sourcePath(plan.target.slug) + "/" + name,
      collected.get(plan.manifest.source_directory + "/" + name)!,
    );
  }
  return { plan, files };
}

async function approveCI(
  settings: Settings,
  request: Request,
  commit: string,
  branch: string,
  git: ReturnType<typeof githubGitReader>,
  get: (route: string) => Promise<Response>,
) {
  try {
    const { workflow_id, workflow_blob, workflows_tree } = settings.ci;
    const resource = "actions/workflows/" + workflow_id;
    const [workflow, tree, entry] = await Promise.all([
      get(resource).then(githubJson).then(
        z.object({
          id: z.literal(Number(workflow_id)),
          path: z.literal(ciFile),
          state: z.literal("active"),
        }).parse,
      ),
      git.entry(commit, ".github/workflows"),
      git.entry(commit, ciFile),
    ]);
    if (
      !workflow || !tree || tree.mode !== "040000" || tree.type !== "tree" ||
      tree.sha !== workflows_tree || !entry || entry.type !== "blob" ||
      entry.mode !== "100644" || entry.sha !== workflow_blob
    ) throw new Stop("ci");
    const list = await listRuns(get, run, "push", commit, branch, resource);
    if (list?.length !== 1) throw new Stop("ci");
    const [r] = list;
    const matchesPath = (path: string) =>
      path === ciFile || path === ciFile + "@" + branch;
    if (
      String(r.id) !== request.ci_run ||
      String(r.run_attempt) !== request.ci_attempt ||
      String(r.repository.id) !== settings.source.id ||
      String(r.head_repository.id) !== settings.source.id ||
      String(r.workflow_id) !== workflow_id ||
      !matchesPath(r.path) || r.event !== "push" || r.head_branch !== branch ||
      r.head_sha !== commit || r.display_title !== "HACE CI " + commit + " push"
    ) throw new Stop("ci");
    const evidence = await inspectRun(
      get,
      r,
      commit,
      matchesPath,
      request.environment === "use",
    );
    if (evidence.status !== "passed" || evidence.job_id !== request.ci_job) {
      throw new Stop("ci");
    }
  } catch {
    throw new Stop("ci");
  }
}
