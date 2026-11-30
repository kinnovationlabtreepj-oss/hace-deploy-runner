import {
  dispatchOnce,
  ExecutionError,
  supabaseCliVersion,
  verifyPrevious,
  verifyStaging,
} from "./execution.ts";
import { scopedPat } from "../lib/supabase_release/provider.ts";
import { verifyObservation } from "../lib/supabase_release/observation.ts";
import {
  approve,
  authorize,
  type Context,
  digest,
  type Plan,
  planSchema,
  type Request,
  requestSchema,
  type Settings,
  settingsSchema,
  sha256,
  Stop,
} from "./plan.ts";

export async function confirmedPlan(
  raw: string,
  stamp: string,
  settings: Settings,
  request: Request,
  context: Context,
) {
  if (raw.length > 24_000 || !sha256.safeParse(stamp).success) {
    throw new Stop("plan");
  }
  try {
    const plan = planSchema.parse(JSON.parse(raw));
    if (
      await digest(plan) !== stamp ||
      plan.settings_sha256 !== await digest(settings) ||
      JSON.stringify(plan.context) !== JSON.stringify(context) ||
      JSON.stringify(plan.request) !== JSON.stringify(request) ||
      request.environment !== context.slot ||
      JSON.stringify(plan.target) !==
        JSON.stringify(settings.targets[request.environment]) ||
      plan.manifest.management_commit !== settings.targets.management_commit
    ) throw new Stop("plan");
    return plan;
  } catch {
    throw new Stop("plan");
  }
}

export async function readback(
  plan: Plan,
  pat: string,
  send: typeof fetch = fetch,
  deployedStamp?: string,
) {
  if (!scopedPat.test(pat)) throw new Stop("authorization");
  const { request, target, manifest } = plan;
  const observation = await verifyObservation(
    { target, manifest, environment: request.environment },
    pat,
    send,
  );
  const result = observation.evidence;
  const [id, version] = request.previous.split(":");
  const versionMatches = result.status === "source_matched" &&
    (request.operation === "verify" ||
      (request.previous === "absent"
        ? result.version === 1
        : result.function_id === id && result.version === Number(version) + 1));
  const fullSourceMatch = result.status === "source_matched" &&
    result.build_files === "matched";
  const lockNotReturned = observation.repeated_lock_only_missing === true;
  const readbackPassed = versionMatches && fullSourceMatch &&
    observation.anonymous_protection === "protected";
  const writeResult = request.operation === "verify"
    ? "not_requested"
    : deployedStamp && deployedStamp === await digest(plan)
    ? "cli_succeeded"
    : "unknown";
  return {
    ...observation,
    deployment_input: deploymentInput(plan),
    write_result: writeResult,
    deployed_source: {
      runtime_files: fullSourceMatch || lockNotReturned
        ? "matched"
        : "unconfirmed",
      deno_lock: fullSourceMatch
        ? "matched"
        : lockNotReturned
        ? "not_returned"
        : "unconfirmed",
    },
    readback_status: readbackPassed ? "passed" : "unconfirmed",
    status: readbackPassed && writeResult !== "unknown"
      ? "passed"
      : "unconfirmed",
  } as const;
}

function deploymentInput(plan: Plan) {
  return {
    basis: plan.request.operation === "deploy"
      ? "verified_manifest_and_staging"
      : "verified_manifest",
    deno_lock: "matched",
    verified_files: Object.keys(plan.manifest.files).length,
  } as const;
}

const env = (name: string) => Deno.env.get(name);
function required(name: string) {
  const value = env(name);
  if (!value) throw new Stop("authorization");
  return value;
}

async function readJson(path: string, max: number) {
  if ((await Deno.stat(path)).size > max) throw new Stop("input");
  return JSON.parse(await Deno.readTextFile(path));
}

async function output(name: string, value: string) {
  if (value.includes("\n") || value.includes("\r")) throw new Stop("plan");
  await Deno.writeTextFile(
    required("GITHUB_OUTPUT"),
    name + "=" + value + "\n",
    { append: true },
  );
}

function evidence(plan: Plan, stamp: string) {
  return {
    ...plan.context,
    settings_sha256: plan.settings_sha256,
    operation: plan.request.operation,
    environment: plan.request.environment,
    target: plan.target,
    candidate: plan.request.candidate_sha,
    base: plan.request.base_sha,
    pull_number: plan.request.pull_number,
    commit: plan.manifest.commit,
    tree: plan.manifest.tree,
    ci_run: plan.request.ci_run,
    ci_job: plan.request.ci_job,
    ci_attempt: plan.request.ci_attempt,
    stamp,
  };
}

export function stopMessage(error: unknown) {
  if (error instanceof Stop) {
    const message = "A+ stopped: " + error.code;
    return error.diagnostic
      ? message + "\nA+ diagnostic: " + JSON.stringify(error.diagnostic)
      : message;
  }
  return "A+ stopped: " +
    (error instanceof ExecutionError ? error.reason : "unconfirmed");
}

if (import.meta.main) {
  try {
    const [step] = Deno.args;
    if (Deno.args.length !== 1) throw new Stop("input");
    const settings = settingsSchema.parse(
      await readJson(required("AP_SETTINGS"), 8192),
    );
    const context = authorize(settings, env);
    if (step === "authorize") {
      console.log(JSON.stringify({ authorized: true, ...context }));
    } else {
      const event = await readJson(required("GITHUB_EVENT_PATH"), 192 * 1024);
      const request = requestSchema.parse(event?.inputs);
      if (request.environment !== context.slot) throw new Stop("authorization");
      const location = required("RUNNER_TEMP") + "/hace-i3-5";
      if (step === "prepare") {
        const { plan, files } = await approve(
          settings,
          request,
          context,
          required("AP_GITHUB_READ"),
        );
        if (request.operation === "deploy") {
          const dir = location + "/package";
          try {
            await Deno.mkdir(dir);
            for (const [path, bytes] of files) {
              const file = dir + "/" + path;
              await Deno.mkdir(file.slice(0, file.lastIndexOf("/")), {
                recursive: true,
              });
              await Deno.writeFile(file, bytes, { createNew: true });
            }
            await verifyStaging({ ...plan, operation: request.operation }, dir);
          } catch {
            throw new Stop("staging");
          }
        }
        const stamp = await digest(plan);
        console.log(JSON.stringify({
          ...evidence(plan, stamp),
          deployment_input: deploymentInput(plan),
          manifest: plan.manifest,
        }));
        await output("plan", JSON.stringify(plan));
        await output("stamp", stamp);
      } else {
        const stamp = required("AP_STAMP");
        const plan = await confirmedPlan(
          required("AP_PLAN"),
          stamp,
          settings,
          request,
          context,
        );
        const input = {
          target: plan.target,
          manifest: plan.manifest,
          operation: request.operation,
          expected: request.previous || undefined,
        };
        if (step === "preflight" && request.operation === "deploy") {
          const current = await verifyPrevious(
            input,
            required("AP_SUPABASE_READ"),
          );
          console.log(
            JSON.stringify({ ...evidence(plan, stamp), previous: current }),
          );
          await output("previous", current);
        } else if (step === "deploy" && request.operation === "deploy") {
          if (required("AP_PREVIOUS") !== request.previous) {
            throw new Stop("previous_version");
          }
          if (required("AP_CLI_VERSION") !== supabaseCliVersion) {
            throw new Stop("authorization");
          }
          const result = await dispatchOnce(
            input,
            location,
            required("AP_SUPABASE_WRITE"),
            () => output("attempted", "true"),
            ({ binary, options }, signal) =>
              new Deno.Command(binary, {
                ...options,
                args: [...options.args],
                signal,
              }).spawn(),
          );
          console.log(JSON.stringify({ ...evidence(plan, stamp), ...result }));
          if (result.write_result === "cli_succeeded") {
            await output("deployed_stamp", stamp);
          } else Deno.exitCode = 1;
        } else if (step === "readback") {
          const result = await readback(
            plan,
            required("AP_SUPABASE_READ"),
            fetch,
            env("AP_DEPLOYED_STAMP"),
          );
          console.log(JSON.stringify({ ...evidence(plan, stamp), ...result }));
          if (result.status !== "passed") Deno.exitCode = 1;
        } else throw new Stop("input");
      }
    }
  } catch (error) {
    console.error(stopMessage(error));
    Deno.exitCode = 1;
  }
}
