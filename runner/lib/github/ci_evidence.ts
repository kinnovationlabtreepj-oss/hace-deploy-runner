import { z } from "zod";
import { githubJson } from "./git_objects.ts";
import { type RunResult, unsuccessfulConclusion } from "./ci_result.ts";

type Request = (route: string) => Promise<Response>;

export const numberId = z.number().int().positive().max(
  Number.MAX_SAFE_INTEGER,
);
const repoId = z.object({ id: numberId });
export const run = z.object({
  id: numberId,
  workflow_id: numberId,
  repository: repoId,
  head_repository: repoId,
  run_attempt: numberId,
  event: z.string(),
  head_branch: z.string(),
  head_sha: z.string(),
  path: z.string(),
  display_title: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
});
export const job = z.object({
  id: numberId,
  run_id: numberId,
  run_attempt: numberId,
  head_sha: z.string(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  steps: z.array(
    z.object({
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
    }),
  ).optional(),
});

export async function listRuns<T extends z.infer<typeof run>>(
  request: Request,
  schema: z.ZodType<T>,
  event: string,
  revision: string | undefined,
  branch: string | undefined,
  workflow: string,
  createdSince?: number,
) {
  const rows: T[] = [];
  const params = new URLSearchParams({
    event,
    per_page: "25",
  });
  if (revision) params.set("head_sha", revision);
  if (branch) params.set("branch", branch);
  if (createdSince !== undefined) {
    params.set(
      "created",
      ">=" + new Date(Math.floor(createdSince / 1000) * 1000).toISOString(),
    );
  }
  let total: number | undefined;
  for (let page = 1; page <= 40; page++) {
    params.set("page", String(page));
    const list = z.object({
      total_count: z.number().int().nonnegative(),
      workflow_runs: z.array(schema).max(25),
    })
      .parse(await githubJson(await request(workflow + "/runs?" + params)));
    total ??= list.total_count;
    if (total > 1000 || total !== list.total_count) return null;
    rows.push(...list.workflow_runs);
    if (rows.length === total) {
      return new Set(rows.map((r) => r.id)).size === total ? rows : null;
    }
    if (rows.length > total || list.workflow_runs.length < 25) return null;
  }
  return null;
}

export async function inspectRun(
  request: Request,
  r: z.infer<typeof run>,
  candidate: string,
  matchesPath: (path: string) => boolean,
  production: boolean,
): Promise<RunResult> {
  const ids = { run_id: String(r.id), attempt: r.run_attempt };
  if (r.status === "in_progress") return { ...ids, status: "running" };
  if (["queued", "waiting", "requested", "pending"].includes(r.status)) {
    return { ...ids, status: "queued" };
  }
  if (r.status !== "completed") return { status: "unknown" };
  const jobs = z.object({
    total_count: z.number().int().nonnegative(),
    jobs: z.array(job).max(2),
  }).parse(
    await githubJson(
      await request(
        "actions/runs/" + r.id + "/attempts/" + r.run_attempt +
          "/jobs?per_page=2",
      ),
    ),
  );
  const latest = run.parse(
    await githubJson(await request("actions/runs/" + r.id)),
  );
  if (
    !matchesPath(latest.path) ||
    JSON.stringify({ ...latest, path: r.path }) !== JSON.stringify(r) ||
    jobs.total_count !== jobs.jobs.length || jobs.total_count > 1
  ) {
    return { status: "unknown" };
  }
  const j = jobs.jobs[0];
  if (!j) {
    const conclusion = unsuccessfulConclusion.safeParse(r.conclusion);
    if (conclusion.success) {
      return { ...ids, status: "not_run", conclusion: conclusion.data };
    }
    return { ...ids, status: "unknown" };
  }
  if (
    j.run_id !== r.id || j.run_attempt !== r.run_attempt ||
    j.head_sha !== r.head_sha || j.name !== "Verify " + candidate ||
    j.status !== "completed"
  ) return { status: "unknown" };
  if (
    r.conclusion === "success" && j.conclusion === "success" &&
    ["Verify revision", "Build", "Test"].every((name) =>
      j.steps?.filter((s) =>
          s.name === name && (production ||
            (s.status === "completed" && s.conclusion === "success"))
        ).length === 1 &&
      j.steps.some((s) =>
        s.name === name && s.status === "completed" &&
        s.conclusion === "success"
      )
    )
  ) {
    return { ...ids, job_id: String(j.id), status: "passed" };
  }
  if (
    ["failure", "cancelled", "timed_out", "action_required"].includes(
      r.conclusion ?? "",
    )
  ) return { ...ids, job_id: String(j.id), status: "failed" };
  return { status: "unknown" };
}
