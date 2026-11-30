import { dirname, join } from "node:path";
import { auditText, type Files, verifyBundle } from "./integrity.ts";

const workflow = ".github/workflows/aplus.yml";
const dispatch = ".github/workflows/aplus-dispatch.yml";
const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

export function pinCaller(
  template: string,
  repository: string,
  commit: string,
) {
  if (
    !/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/.test(repository) ||
    [".", ".."].includes(repository.split("/")[1]) ||
    !/^[0-9a-f]{40}$/.test(commit)
  ) throw Error("invalid_common_reference");
  const localJobs = /^ {4}uses: \.\/\.github\/workflows\/aplus\.yml$/gm;
  if ([...template.matchAll(localJobs)].length !== 4) {
    throw Error("invalid_caller_template");
  }
  return template.replaceAll(
    localJobs,
    "    uses: " + repository + "/" + workflow + "@" + commit,
  );
}

function from(files: Files, path: string) {
  const bytes = files.get(path);
  if (!bytes) throw Error("incomplete_bundle");
  return bytes;
}

export async function stage(
  bundle: string,
  packageSha: string,
  settingsPath: string,
  destination: string,
  common?: { repository: string; workflow_sha: string },
) {
  const { files, runnerSha } = await verifyBundle(bundle, packageSha);
  const info = await Deno.lstat(settingsPath);
  if (!info.isFile || info.size > 8192) throw Error("invalid_settings");
  const settings = JSON.parse(await Deno.readTextFile(settingsPath));
  if (!settings || Array.isArray(settings) || settings.version !== 1) {
    throw Error("invalid_settings");
  }
  const caller = from(files, "fallback/aplus-dispatch.yml");
  const localWorkflow = from(files, "fallback/aplus.yml");
  if (!decoder.decode(localWorkflow).includes("\n  AP_MODE: local\n")) {
    throw Error("invalid_local_workflow");
  }
  if (
    common &&
    !decoder.decode(from(files, workflow)).includes("\n  AP_MODE: common\n")
  ) {
    throw Error("common_bundle_required");
  }
  const adopted = new Map(
    [...files].filter(([path]) =>
      path.startsWith("runner/") ||
      path.startsWith("tools/") || path.startsWith("fallback/") ||
      ["LICENSE", "README.md", "THIRD_PARTY.md", "aplus-target.example.json"]
        .includes(path)
    ),
  );
  adopted.set(workflow, localWorkflow);
  adopted.set(
    dispatch,
    common
      ? encoder.encode(
        pinCaller(
          decoder.decode(caller),
          common.repository,
          common.workflow_sha,
        ),
      )
      : caller,
  );
  const { common: _oldCommon, runner_sha256: _oldRunner, ...scope } = settings;
  adopted.set(
    "aplus-target.json",
    encoder.encode(
      JSON.stringify(
        {
          ...scope,
          runner_sha256: runnerSha,
          ...(common && { common }),
        },
        null,
        2,
      ) + "\n",
    ),
  );
  auditText(adopted);
  await Deno.mkdir(destination);
  for (const [path, bytes] of adopted) {
    const location = join(destination, path);
    await Deno.mkdir(dirname(location), { recursive: true });
    await Deno.writeFile(location, bytes, { createNew: true });
  }
  return { package_sha256: packageSha, runner_sha256: runnerSha };
}

if (import.meta.main) {
  try {
    const [
      mode,
      bundle,
      packageSha,
      settings,
      destination,
      repository,
      revision,
    ] = Deno.args;
    if (mode === "verify" && Deno.args.length === 3) {
      const result = await verifyBundle(bundle, packageSha);
      console.log(
        JSON.stringify({
          package_sha256: result.packageSha,
          runner_sha256: result.runnerSha,
        }),
      );
    } else if (mode === "stage" && [5, 7].includes(Deno.args.length)) {
      console.log(
        JSON.stringify(
          await stage(
            bundle,
            packageSha,
            settings,
            destination,
            repository === undefined
              ? undefined
              : { repository, workflow_sha: revision },
          ),
        ),
      );
    } else throw Error("invalid_arguments");
  } catch {
    console.error("A+ package stopped: inputs or integrity unconfirmed.");
    Deno.exitCode = 1;
  }
}
