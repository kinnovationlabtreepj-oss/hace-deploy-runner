import {
  configPath,
  type DeploymentManifest,
  hashSource,
} from "../lib/supabase_release/manifest.ts";
import {
  scopedPat,
  supabaseFunctionVersion,
} from "../lib/supabase_release/provider.ts";
import {
  type EdgeTarget,
  sourcePath,
} from "../lib/supabase_release/target.ts";

export const supabaseCliVersion = "3.4.0";

export interface ExecutionInput {
  target: EdgeTarget;
  manifest: DeploymentManifest;
  operation: "deploy" | "verify";
  expected?: string;
}

export class ExecutionError extends Error {
  constructor(
    readonly reason: "authorization" | "staging" | "previous_version",
  ) {
    super(reason);
  }
}

export async function verifyPrevious(
  input: ExecutionInput,
  token: string,
  send: typeof fetch = fetch,
) {
  const seen = await supabaseFunctionVersion(input.target, token, send);
  const actual = seen.status === "active"
    ? [seen.function_id, seen.version, seen.artifact].join(":")
    : seen.status === "missing"
    ? "absent"
    : undefined;
  if (!input.expected || actual !== input.expected) {
    throw new ExecutionError("previous_version");
  }
  return actual;
}

function filesExpected(input: ExecutionInput) {
  return new Map([
    [configPath, input.manifest.config],
    ...Object.entries(input.manifest.files).map(([name, file]) =>
      [sourcePath(input.target.slug) + "/" + name, file] as const
    ),
  ]);
}

export async function verifyStaging(input: ExecutionInput, root: string) {
  const expected = filesExpected(input);
  const seen = new Set<string>();
  const folders = new Set([
    "supabase",
    "supabase/functions",
    sourcePath(input.target.slug),
  ]);
  if (!(await Deno.lstat(root)).isDirectory) {
    throw new ExecutionError("staging");
  }
  async function visit(directory: string) {
    for await (
      const item of Deno.readDir(root + (directory ? "/" + directory : ""))
    ) {
      const path = directory ? directory + "/" + item.name : item.name;
      if (item.isDirectory && folders.has(path)) {
        await visit(path);
        continue;
      }
      const file = expected.get(path);
      if (!item.isFile || !file) throw new ExecutionError("staging");
      const info = await Deno.lstat(root + "/" + path);
      if (
        !info.isFile || info.size !== file.bytes || (info.nlink ?? 1) !== 1 ||
        await hashSource(await Deno.readFile(root + "/" + path)) !== file.sha256
      ) throw new ExecutionError("staging");
      seen.add(path);
    }
  }
  await visit("");
  if (seen.size !== expected.size) throw new ExecutionError("staging");
}

export function deploymentCommand(
  input: ExecutionInput,
  location: string,
  token: string,
) {
  if (input.operation !== "deploy" || !scopedPat.test(token)) {
    throw new ExecutionError("authorization");
  }
  return {
    binary: location + "/bin/supabase",
    options: {
      args: [
        "functions",
        "deploy",
        input.target.slug,
        "--remote=" + input.target.project_ref,
        "--use-api",
        "--no-verify-jwt",
        "--yes",
      ],
      cwd: location + "/package",
      clearEnv: true,
      env: {
        SUPABASE_HOME: location + "/home",
        SUPABASE_ACCESS_TOKEN: token,
        SUPABASE_API_MAX_RETRIES: "0",
        SUPABASE_TELEMETRY_DISABLED: "1",
      },
      stdin: "null",
      stderr: "null",
      stdout: "null",
    } as const,
  };
}

type WriteResult = { write_result: "cli_succeeded" } | {
  write_result: "unknown";
  write_diagnostic:
    | "cli_start_failed"
    | "cli_nonzero_exit"
    | "cli_timeout"
    | "unknown";
};

export async function dispatchOnce(
  input: ExecutionInput,
  location: string,
  token: string,
  started: () => Promise<void>,
  launch: (
    command: ReturnType<typeof deploymentCommand>,
    signal: AbortSignal,
  ) => Pick<Deno.ChildProcess, "status">,
  deadline = () => AbortSignal.timeout(120_000),
): Promise<WriteResult> {
  await verifyStaging(input, location + "/package");
  const command = deploymentCommand(input, location, token);
  // Publish the readback marker before starting the subprocess. No failure
  // after this point authorizes another write.
  await started();
  const signal = deadline();
  let child;
  try {
    child = launch(command, signal);
  } catch {
    return { write_result: "unknown", write_diagnostic: "cli_start_failed" };
  }

  try {
    const status = await child.status;
    if (status.success) return { write_result: "cli_succeeded" };
    if (!signal.aborted && status.signal === null && status.code !== 0) {
      return { write_result: "unknown", write_diagnostic: "cli_nonzero_exit" };
    }
  } catch {
    // An unavailable status cannot confirm the outcome of the write.
  }
  return {
    write_result: "unknown",
    write_diagnostic: signal.aborted ? "cli_timeout" : "unknown",
  };
}
