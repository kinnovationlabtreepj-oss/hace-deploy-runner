import { type DeploymentManifest } from "./manifest.ts";
import {
  probeSupabaseMcp,
  type ProviderEvidence,
  sourceEvidenceFingerprint,
  supabaseReader,
} from "./provider.ts";
import type { EdgeTarget } from "./target.ts";

export interface ObservationInput {
  target: EdgeTarget;
  manifest: DeploymentManifest;
  environment: "test" | "use";
}

export function onlyMissingLock(
  evidence: ProviderEvidence,
  manifest: ObservationInput["manifest"],
) {
  if (
    evidence.status !== "source_matched" ||
    evidence.build_files !== "incomplete"
  ) {
    return false;
  }
  const { diagnostic } = evidence;
  const multipart = diagnostic?.multipart;
  if (
    diagnostic?.deno_lock !== "missing" || diagnostic.check !== undefined ||
    !["multipart_form_data", "multipart_mixed"].includes(
      diagnostic.body_format,
    ) ||
    multipart?.framing !== "complete" || !multipart.root_basis ||
    multipart.file_root !== "consistent"
  ) return false;

  const names = Object.keys(manifest.files).sort();
  const lock = names.indexOf("deno.lock");
  if (
    lock < 0 || multipart.expected_files.length !== names.length ||
    !multipart.expected_files.every((result, slot) =>
      result === (slot === lock ? "not_seen" : "matched")
    )
  ) return false;

  const slots = new Set<number>();
  let metadataParts = 0;
  for (const part of multipart.parts) {
    if (part.kind === "metadata") {
      if (
        ++metadataParts > 1 || part.shape === "invalid" ||
        part.shape === "duplicate_keys" ||
        [part.deno2_entrypoint_path, part.entrypoint_path, part.import_map_path]
          .some(
            (path) => path.comparison === "mismatch",
          )
      ) return false;
      continue;
    }
    if (
      part.kind !== "file" || part.result !== "matched" ||
      part.slot === undefined ||
      multipart.expected_files[part.slot] !== "matched" || slots.has(part.slot)
    ) {
      return false;
    }
    slots.add(part.slot);
  }
  return slots.size === names.length - 1;
}

export async function verifyObservation(
  input: ObservationInput,
  token: string,
  send: typeof fetch = fetch,
  now = () => new Date().toISOString(),
) {
  const { target, manifest } = input;
  const read = supabaseReader(target, token, send);
  let evidence: ProviderEvidence = await read(target, manifest);
  let anonymousProtection;
  let repeatedLockOnlyMissing = false;
  if (evidence.status === "source_matched") {
    const probe = await probeSupabaseMcp(target, send);
    const after = await read(target, manifest);
    if (after.status === "unknown") evidence = after;
    else if (
      await sourceEvidenceFingerprint(evidence) ===
        await sourceEvidenceFingerprint(after)
    ) {
      anonymousProtection = probe;
      repeatedLockOnlyMissing = onlyMissingLock(evidence, manifest) &&
        onlyMissingLock(after, manifest);
    } else {
      evidence = { status: "unknown", reason: "changed" };
    }
  }
  return {
    basis: "operator_observation",
    checked_at: now(),
    environment: input.environment,
    ...target,
    expected_commit: manifest.commit,
    expected_tree: manifest.tree,
    evidence,
    ...(repeatedLockOnlyMissing && { repeated_lock_only_missing: true }),
    ...(anonymousProtection === undefined
      ? {}
      : { anonymous_protection: anonymousProtection }),
  } as const;
}
