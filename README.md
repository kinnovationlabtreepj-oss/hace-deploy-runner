# Supabase Edge deployment

This package is source available under the [HACE Deployment Runner License v1.0](LICENSE), which has no OSI approval. The license takes effect for each version when the rights holder officially publishes or provides that version with the license. See [THIRD_PARTY.md](THIRD_PARTY.md) for upstream terms.

This package is for one application with a private development repository and a separate private deployment repository. It supports a single Supabase Edge Function source directory, a pinned single-job Deno Edge CI workflow, and candidate changes limited to one configured feature file. A repository administrator adopts the execution code and owns the deployment repository, its main branch, and its credentials. The normal development workflow needs no write access to that repository. The application's workflow builds and tests the candidate before the administrator dispatches a deployment. The retained independent package lets the application owner maintain the deployment setup without the distributor or a HACE connection.

## Adopt and keep a complete copy

1. Obtain the reviewed package for an exact Git commit. Use a clean export of the distribution, such as Git fetch of the approved SHA followed by git archive of that exact commit. Check the commit against the review and export into a new directory. A Git export omits repository history. Obtain the expected SHA-256 of **PACKAGE.sha256** from the review record, outside the candidate package. Review the local tool before running it. The manifest covers the complete payload, including LICENSE, workflow, README, settings example, attribution and local tools. Its own checksum is the separately recorded value.

~~~bash
# Run in a local Git cache. Use the reviewed distribution URL and full SHA.
git fetch --no-tags "$distribution_url" "$approved_sha"
test "$(git rev-parse FETCH_HEAD)" = "$approved_sha"
mkdir "$bundle"
git archive --format=tar "$approved_sha" | tar -xf - -C "$bundle"
~~~

2. Create a separate, trusted **aplus-target.json** from the example or reuse the current reviewed settings. Enter caller/source repository names and numeric IDs, operator ID, candidate prefix, management commit, CI workflow ID and pinned workflow blob/tree, and the test/use project and slug. Use distinct project/slug pairs. The same slug can appear in separate projects. Keep the trusted settings in the deployment repository and credentials in its secret store.
3. Use the selected bundle's reviewed local tool after independently checking its manifest checksum and listed file hashes. Each staging command writes to a fresh directory for review and does not edit a repository or contact providers. Use the retained reviewed bundle and settings to repeat a prior selection.

~~~bash
# bundle=/path/to/clean-export
# hash=the reviewed SHA-256 of PACKAGE.sha256
# settings=/path/to/reviewed/aplus-target.json
# helper=/path/to/reviewed/tools/adopt.ts
# stage=/path/to/new-review-stage
deno run --no-config --no-remote --no-npm --no-prompt --allow-read="$bundle" \
  "$helper" verify "$bundle" "$hash"
deno run --no-config --no-remote --no-npm --no-prompt \
  --allow-read="$bundle,$settings" --allow-write="$stage" \
  "$helper" stage "$bundle" "$hash" "$settings" "$stage" OWNER/REPO FULL_COMMIT_SHA
~~~

The second command selects the common reference and requires the common package. Give the same approved repository and full SHA that supplied this clean export. For independent mode, omit the last two arguments and use a fresh staging path. The staged caller uses the saved local workflow, and its settings contain the matching runner digest. The local workflow derives its executor repo and SHA from the caller. The common mode retains the same local workflow and runner for fallback.

4. Review the staged caller, local workflow, runner, target settings, LICENSE and third-party notices together. Compare the staged files with the target checkout before committing. If a target README.md or LICENSE already exists, treat it as user-managed unless the verified previous stage has the same file at that path and the bytes still match. Stop on a conflict, including a missing or locally edited managed file, and resolve the path or contents in a separate reviewed change. Keep the user's file and the complete package in separate locations if they need different contents. Apply the reviewed set in a single commit in the authorized deployment repo and preserve unrelated files. Keep the verified package, its expected checksum, target settings and adopted revisions in versioned user-controlled storage. A received tar/ZIP, a URL, or an Actions artifact can be transport. Keep a complete user-owned copy after adoption.
5. For an update, fetch the next approved fixed SHA, export and verify it, and use the same staging command with the existing reviewed target settings. Compare the full staged file set with the previous adoption, including removed managed paths. Adopt the selected version's LICENSE and third-party notices together with its reference, local workflow, runner and digest. For a rollback, regenerate a fresh stage from the saved previous bundle and its recorded pins. An independent switch can also regenerate the caller and settings from the saved bundle without the distributor. Review the rollout or rollback as a Git change. Restoring an application version follows the separate approved source and deployment checks.

To update from an earlier private review bundle, verify the old and new bundles against their respective recorded digests. Use the verified **new bundle's** `tools/adopt.ts` with the previously reviewed settings to stage its LICENSE. The earliest staging helpers predate LICENSE support. A rollback stages the files and notices verified for the selected version. Retain the saved packages and their notices, and review any removal of a managed path explicitly.

The GitHub jobs verify the caller and reusable workflow checkouts independently, verify the complete runner, and record the workflow SHAs and runner digest.

## Run and verify

- In the deployment repository, leave the GitHub token at contents read. Store **AP_GITHUB_READ** as a fine-grained PAT limited to the application repository and the reads for repo, PR, contents and Actions evidence. Store **AP_SUPABASE_TEST_READ** / **AP_SUPABASE_TEST_WRITE** and **AP_SUPABASE_USE_READ** / **AP_SUPABASE_USE_WRITE** with the corresponding Edge Functions access scoped to that slot's project. For two slugs in the same project, the two read slots may both use an already authorized project read credential, and the two write slots may both use an already authorized project write credential. The caller passes only the selected slot's credentials, and verify receives only read credentials. Do not use secret inheritance or DB credentials. Limit who can edit the trusted caller main and its secrets. Confirm available Actions minutes and protections for the actual account and repository before using GitHub-hosted runners.
- The administrator selects the approved workflow on **main** and dispatches **verify** or **deploy** once. Enter the target slot, candidate SHA, approved base SHA, PR number and CI run, job and attempt numbers. For deploy, enter **absent** only for a first deployment, or the expected **Function-ID:version:artifact** from a direct read of the current Function. For verify, leave previous empty. GitHub generates the manifest from current Git objects and validates CI, complete files, exact feature change and current refs. Use takes only the exact adopted version on main. Candidate bytes are staged as data and the workflow never runs the candidate or its tests with a deployment secret.
- The runner independently compares the previous version before the only submit. The result separates the verified deployment input, including the lockfile, from the successful or unknown CLI result and the independent readback. The readback uses the selected slot's read credentials to verify the Function ID, management and source-placement versions where available, artifact, deployed files and anonymous rejection. If both reads confirm all runtime files and the lockfile alone was omitted, the result reports **runtime_files=matched**, **deno_lock=not_returned**, and **readback_status=unconfirmed**. Full readback requires the lockfile to match. An omitted lockfile remains unconfirmed pending a separately reviewed provider-specific acceptance rule.
- On failed preflight or a missing stamp, stop. After an attempted write with an unknown result, inspect the provider's current state and source before deciding on a new operation. The workflow rejects retries of the same run and records a new version only from provider readback. A successful readback following a CLI failure does not make that workflow successful.
- After source and CI verification, the runner reads the repository, pull request and main ref again. Test also rechecks the candidate branch. A temporary merge SHA for an open pull request can change without changing its candidate. Use requires the actual adopted merge SHA to match. A `conflict` diagnostic lists only the fields that changed. `recheck_unconfirmed` reports the final phase, a fixed route label, the failure class and the HTTP status when available. Both stop before plan or stamp output. Confirm the expected revisions and access before a separately approved new dispatch.

## Standard CLI recovery

If Actions or the distributor is unavailable but the application repository, Supabase and the approved permissions survive, use the saved package and target settings to reconstruct the verified staging input. Use the pinned Git candidate/adopted version, approved management version, PR/branch and CI evidence to validate the same exact file set with Git blob IDs, sizes and SHA-256. Stage only **supabase/config.toml** and the verified files under **supabase/functions/<approved-slug>/** in an empty directory. Keep runtime configuration, tests, CI and any migrations in the application repository. Do not put these additional files in the CLI stage. Use a verified Supabase CLI 3.4.0 distribution and check the flags with **functions deploy --help**.

On a trusted checkout of the development repository, use **git archive --format=tar** with the exact approved commit and only the config and approved source directory paths. Extract into a new directory and rename the source directory to the configured target slug. Verify the staged bytes with **git hash-object --no-filters**, **sha256sum** or **Get-FileHash**, and check the sizes and complete file list. Check the live PR, Git ref and CI identity before proceeding. The **verify** operation records the manifest in the prepare log when the independent repository remains available. Keep a copy alongside the source evidence for use if Actions is unavailable later. Use only manifests whose reviewed revisions and CI still match the intended target.

Independently confirm the target with read credentials using the official metadata and body API. For first deployment, require both detail 404 and absence in the list. For an update, compare identity, current management version and artifact immediately before the write. With the separately authorized short-lived write credential provided to the CLI process, issue only:

    supabase functions deploy <approved-slug> --remote=<approved-project-ref> --use-api --no-verify-jwt --yes

Use **--yes** only after the operator approves that exact operation. After the command, discard the process credential and read metadata, body and metadata again with the separate read capacity. Verify the same Function and expected version transition, match source bytes with the manifest, check anonymous rejection and perform the separately approved authenticated operation. Preserve uncertainty for incomplete data or unknown write results and consult the provider state before any further write. Use the same procedure with a separately approved restoration source when recovering the application. Store credentials in the owner's secret manager. Do not supply them as command arguments or store them in the package or logs.

Use the documented Function detail and body endpoints for readback. The detail endpoint establishes the Function ID and version; the body endpoint is the independent source observation. Compare the detail responses before and after downloading the body, and use the placement reported with the entrypoint to locate the exact files. For ambiguous or incompatible provider responses, retain the evidence and hold the readback conclusion. [Function details](https://supabase.com/docs/reference/api/v1-get-a-function) · [Function body](https://supabase.com/docs/reference/api/v1-get-a-function-body)
