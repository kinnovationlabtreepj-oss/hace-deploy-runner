import { z } from "zod";

export const id = z.string().regex(/^[1-9][0-9]{0,15}$/).refine((v) =>
  Number.isSafeInteger(Number(v))
);
export const unsuccessfulConclusion = z.enum([
  "cancelled",
  "failure",
  "timed_out",
  "action_required",
  "skipped",
  "neutral",
  "stale",
  "startup_failure",
]);
export const runResult = z.strictObject({
  status: z.enum([
    "absent",
    "unknown",
    "queued",
    "running",
    "passed",
    "failed",
    "not_run",
  ]),
  conclusion: unsuccessfulConclusion.optional(),
  run_id: id.optional(),
  attempt: z.number().int().positive().optional(),
  job_id: id.optional(),
});
export type RunResult = z.infer<typeof runResult>;
