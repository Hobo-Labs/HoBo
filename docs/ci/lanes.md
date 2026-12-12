---
type: Maintenance Note
title: "CI lanes"
description: "How Fabric plans and runs pull-request and merge-group checks."
tags: [hobo, ci, lanes, performance]
---

# CI lanes

Every CI path has one end-to-end target of **under ten minutes**. Start the
clock at creation of the triggering run. Stop when its last required result
is available, including any required downstream workflow. This covers PRs,
merge groups, main, dispatches and scheduled promotions. Runner waits, setup,
retries and reporting consume that same budget. Parallel jobs overlap on the
clock. For example, two consecutive six-minute jobs take twelve minutes even
if both succeed. Job timeouts bound failures, and lane estimates size buckets.

Cold single-worker runs have a tighter optimization goal of under five minutes,
and workspace tests under three. For a CI/CD path with captured delivery
evidence, `scripts/ci/measure-cicd-gauntlet.mts` checks the full interval.
Report before-and-after wall times on comparable inputs and cache states.

Every check a pull request or merge group needs is a **lane**: `scripts/ci/lanes/<id>.sh`
plus `scripts/ci/lanes/<id>.json`. `scripts/ci/ci-lanes.mts` plans, runs and gates them.

- **Plan** (`ci-lanes.mts plan`) selects lanes by event, changed paths, reusable evidence when
  supplied, and optional scope scripts. With an unknown base, it plans every eligible lane.
  The planner still groups lanes for callers that use bucket jobs.
- **Fabric** routes the `Validate planned checks` job through RelayRunner.
  The job checks out full history, plans lanes from the tested tree, and runs the lane list in
  that checkout. The pinned checkout action uses Git's automatic parallel checkout.
  When the merge-group tree equals its base, Fabric skips the diff-driven workspace,
  scripts, model and integration lanes and retains action-lock, runner, CI and plugin checks.
  On an unchanged tree, dependency-layer misses install the plugin build's workspace closure.
  The scoped pnpm install uses symlinked executables and bounded package-fetch concurrency.
  It runs workspace preparation and resolves native binaries from the lockfile's platform
  packages. Dependency lifecycle hooks continue to run on full installs.
  Effect diagnostics use their own tool workspace, so their native compiler is installed
  by the full development install and stays outside the plugin build closure.
  Protobuf generation resolves Buf from the schema tooling workspace.
  Without a local Turbo archive or a configured remote tier, the plugin lane compiles that
  closure in one pass with the workspace compiler driver before validating the relay's
  generated sources, bundling and validating the plugin. The Vercel deployment CLI
  is installed separately by the full workspace install.
  The architecture guard classifies private manifests under `tools/` that declare
  only development dependencies as tooling when the workspace contains no code.
  The pinned version toolchain is prepared alongside that build and must pass before
  bundle validation. The runner and Fabric contracts run alongside the cold plugin
  validation. The gate waits for both branches.
  Same-repository hosted runs can restore main's pnpm store before installing dependencies.
  An unreadable base keeps the full fallback. The scripts-test lane checks the current Fabric workflow alongside the
  standalone workflows. A second job publishes the required check names from validation.
  Its relay requests GitHub-hosted `ubuntu-latest` so reporting can run during third-party pickup failures.
  Pull-request validation has a 90-minute limit so broad changes can finish all selected lanes;
  merge-group validation has a 40-minute job timeout within the `main` ruleset's 45-minute status
  check timeout, leaving time to publish the required checks. The queue deadline bounds each merge
  group, including runner allocation and reporting. GitHub can rebuild a group when the queue's
  order or inputs change. The status check timeout applies to each group, while the PR's displayed
  queue age includes the time spent across those rebuilds. Runs 48128680996 and 48129601262 reached
  the previous PR limit while still testing.
  The longer PR budget does not extend individual lane timeouts or remove any selected checks.
  Update the Actions lock when the workflow adds or removes an external action.
  Agent and queue-relay Git subprocesses clear inherited Git repository and index locations
  before operating on their own workspaces, including when invoked from a Git hook.

- **Estimates**: a lane's `seconds` is what its work took in the job it replaced, less that job's
  checkout, preflight, store restore and install, at the 75th percentile of recent successful runs,
  and its `notes` name the runs; a lane whose old job never did its work in those runs keeps an
  estimate. A sharded lane's `seconds` is one shard's. A lane whose work alone passes the
  budget is split rather than trimmed: `state-machine-verification` runs three shards of the sorted
  skills, `pricing-gate` three (`test/rivet-composed-live.test.ts`, the rest of the
  `@hobo/iac-alchemy-rivet` suite, whose WIT queue live test needs `@hobo/runtime-wit` built (declared in `scripts/checks/test-deps-runtime-reaches.json`), and the rest of the cone),
  and `pricing-models` two halves of its model list. Each pricing-model shard runs
  its assigned checkers concurrently, divides its worker budget by the number of
  shards, uses the pinned model checker, and gives each checker its own scratch
  directory. The worker pool passes checker paths as arguments and suppresses
  empty batches. A failing checker fails the shard after the pool finishes.
- **Run** (`ci-lanes.mts run --lanes=a,b:0`): a bucket job checks out, runs preflight (tools are
  the union the lanes ask for), restores the Turbo cache and installs once. Hosted bootstrap
  installs scoped tools such as Z3 only when requested. It then runs its lanes:
  non-Turbo lanes concurrently, starting with the longest estimates, and `turbo: true` lanes one at
  a time in plan order. Fabric builds release integration dependencies once and lets Vitest schedule
  both integration projects within the runner's worker budget. Each lane gets private `LANE_TMP`
  and `LANE_ARTIFACTS`; `pricing-models` uses `scripts/lib/model-check.mts` with a separate temporary
  directory for each checker. Exit 78 means "not needed for this diff". The runner sets its
  exit status and lets Node flush standard output, so a long failing lane's whole log reaches the
  job log instead of being cut off at the pipe buffer; `scripts/test/ci-lanes-output.test.ts`
  pipes a 20,000-line failing lane through the runner and checks its last line and error annotation.
  The AWS emulator runner sends both KMS and Batch scenarios to its Moto instance; official-only
  mode skips those Moto-backed scenarios.
- **Gate** (the required `PR impact gate`) reports the validation result under the
  required check names. If the original validation job failed before any step
  started, Fabric probes the failed job and can route one retry before
  reporting. Both attempts and the intervening wait share the original clock.
  The reporting job runs on its relay, uses no repository code, and mirrors
  the gate under `CI runner image (mise oci)`, `CI fabric contract guard`,
  `Secret scan`, `artifact signing and install verification` and the legacy
  developer cold-loop context. Its `!cancelled()` guard releases the
  concurrency group when a newer push cancels the run.

Fabric flattens the planned buckets for PRs and merge groups and executes the
selected lanes in the validation checkout. The separate reporting job uses its
own relay. The standalone actions lock, pricing and release workflows keep
their push, tag, schedule or dispatch triggers as applicable.

CLI, CD core, commands, and Alchemy Rivet suites use Vitest file shards when their estimated runtime
warrants it. Every shard receives a distinct `--shard` index, and subsets pass the
same selected file list to each index. CLI Vitest shards balance files using
checked-in duration estimates with a small default for unmeasured files. The commands
suite retains full coverage for workspace dependency changes. Package tests with
custom commands remain unsplit.
After a successful shared workspace build, available workers take the longest
estimated test commands first across the planned shards. Each command has its
own scratch directory and retains its shard's identity in the logs.
The CLI topology integration tests reuse Node bytecode across subprocesses
while giving each test its own project and home directory.

The PR release contract checks each selected OCI image against its live contract
using the pinned runtime or carrier base. The SDK, CLI and MCP use a dedicated
shard so the build can reuse their prerequisite candidates. The runner-image
lane controls when the CI worker image itself needs verification.
The assembler tries the archive format that matches Docker's image store first
and verifies the loaded image identity.
SDK artifact staging owns the shared SDK build before packing and verification.

The pricing lane runs the composed Rivet test separately. The remaining Rivet
tests share the Turbo prerequisites and type checks before running in up to
three duration-balanced Vitest processes. Each process keeps one Vitest worker
and its own temporary state directory.

A lane script must not repeat checkout, preflight, Turbo cache, pnpm store or install, must not
touch git state or `$GITHUB_OUTPUT`/`$GITHUB_ENV`, and must keep its own scope check.

The scripts lane runs only the `scripts/test/*.test.ts` files a change reaches.
`scripts-tests.scope.sh` feeds the diff to `scripts/ci/scripts-test-selection.mts`,
which selects a changed test file, every test that imports a changed file directly or
transitively (through the dependent-tests import walker, workspace packages included),
and every test that names a changed file or one of its directories by path, in its
own source, in a module it imports, in a script it runs or as a workspace package
name. A named directory that holds workspace packages (such as `packages`) counts
only its own files and the `package.json` files below it. A change to the shared test infrastructure (`package.json`, `pnpm-lock.yaml`,
`pnpm-workspace.yaml`, root `tsconfig*.json`, `turbo.json`, `mise.toml`, `mise.lock`,
the root Vitest config and its setup files, `scripts/test/support/`, the scripts lane
files, `scripts/dev/run-tests.ts` and the selection's own imports) runs every test,
and so does a change under `scripts/test/` or `.github/` that no test traces. The
scope prints one shard per quarter of the suite selected (`shards=[0]` up to
`[0, 1, 2, 3]`) and exits 78 when no test is selected. Merge groups select the same
way against the merge-group base; with no base, or when the selection fails, all
four shards run every test. The lane recomputes the list and
passes it to `scripts-test-imports.mts` and `pnpm run test:scripts` with
`--files-from`. Subprocess-heavy scripts tests reuse Node's compiled bytecode
within the shard. An individual lane passes its `LANE_SHARD` and `LANE_SHARDS`
as the same shard argument to import discovery and the test runner. When the
runner batches scripts shards, it sets `SCRIPTS_SHARD_BATCH` and runs the
selected list without an additional shard argument. Coverage runs retain the
caller's cache settings. The static release contract tests (`RELEASE_CONTRACT_TESTS`) run
in the affected scripts lane. The lane's job carries `GITHUB_TOKEN`, so a scripts test that asserts which
authorization a helper sends passes the token explicitly (as
`relay-deploy-workflow.test.ts` passes `""` to `verifyEnvironmentProtection`)
instead of letting it default to the environment. The integration release contract also checks changed
shell syntax and the scoped npm manifest. Docker runs when the release train
builds the layouts it will publish. Each candidate must pass inspection before
handoff. `release-oci-live` gives developers the same inspection for a local
candidate build. The 12 GiB disk guard applies on self-hosted workers.

The changed-file Oxlint check batches up to 2,000 misses per process. For the
34 changed sources in that run it starts one single-threaded Oxlint process
and loads the JS plugins once. The full-repository lint keeps its parallel
shards and both entry points enforce the same anti-slop rules.

## Pricing and provider integration

AWS Yard declares the contract harness as a development dependency so component subprocesses can resolve the TypeScript source loader in an isolated pnpm install.

The AWS emulator lane verifies the pinned package digest on the runner and again
inside a network-isolated staging container. It extracts into a run-owned Docker
volume that the emulator mounts read-only. Shared-filesystem callers may instead
mount the verified executable read-only. Emulator test files run in up to four
workers with a separate Alchemy profile per file. The runner's memory cap can lower the worker count.
The pricing and dispatcher package suites collect their Pact consumer cases.
Cloudflare has a separate workerd lane and main workflow. They typecheck the
storage bindings and exercise the Cloudflare catalog, R2, KV and D1 without starting either AWS emulator.
The D1 initialization timeout test holds a real workerd request until it is
released, then reuses its completed result when checking that initialization
can resume. The broker's generated quote-approval test runs 100 cases with a
60-second limit to allow for loaded CI workers.
The AWS and Cloudflare suites both select changes to SigV4, which signs AWS and R2 requests.
The R2 adapter selects Cloudflare. The CD S3 artifact-store package runs its own workspace tests.
Provider-owned changes select their own suite. Shared pricing, runtime and
workspace inputs select both. Each provider workflow calls its PR lane script.

## Promotion stages

| Environment or decision | Automatic work | Separate cadence or manual work |
| --- | --- | --- |
| Integration on a ready PR or merge group | Fabric plans affected workspace, script, CLI behavior, dependency, consumer, trust, action and secret checks. The aggregate reporter preserves the required contexts. A failed validation can trigger the recovery probe. | Developer bootstraps, CI parity, formal models, mutation sweeps and forced cold Pages builds run on request. |
| Integrated main | Fabric checks the push, Actions lock verifies changed action pins, pricing and fleet integration check their affected paths. The dependency-image publisher and store prewarm maintain CI inputs. | Pricing and provider emulator jobs ignore edits confined to proof models, checker drivers or the scorecard. Product source, CUE contracts and mixed diffs retain product validation. |
| Release candidate and stable | The HoBo train qualifies the daily revision or authorized release, inspects image layouts, publishes digests, attests and promotes. Pages checks WIT inputs and the site at rollout. Pricing packs, installs and verifies its tagged tarball. The ts-autocode release checks its npm contents. | Integrating a pinned ts-autocode dependency checks the consumer surface. Pricing packaging, live OCI and the full CLI pnpm-deploy rehearsal are available on demand. The release CLI bundles its SDK overlay. Integration exercises the tarball overlay and verifies a consumer import. |
| Operations and evidence | CI health and fleet probes, queue recovery, PR supersession, the provider ledger, scheduled examples and nightly fuzzing follow their own triggers. | App credentials, hosting and Vercel evidence, fleet scorecards and runner acceptance have manual entries. Reusable lane and relay workflows run on their caller's event. |

The Rivet topic claim's protobuf records strings. Its package-local CUE definition
restricts topic kinds, digest syntax and actor identity. These checks apply at
validation. Alchemy also checks registry identity and the source fence against
the current binding. A copied binding, revoked authority or stale digest is a
reachable external input and belongs in the boundary tests. Within a validated
state, enumerate the alternatives its type and contract admit.

Changes to the pricing README and the AWS Yard budget emulator test reach the
changed test and workspace tests or configurations that read those files.
These inputs are outside the packages' exported builds. Missing or unreadable
inputs, test support changes, and package source changes retain broader scope.
An all-subset serial plan restores or builds its Turbo prerequisites once
before running the selected tests. Subset execution bypasses the whole-suite
test-result cache.

A promotion diff that only edits manual fixtures under the root scripts and
test directories still checks root types. Root implementation, product-test,
and shared configuration changes retain both the root suite and typecheck.

The root, pricing test, and AWS Yard test typechecks use the same pinned
compiler as the workspace builds. They retain their project files, file lists,
and no-emit settings, with the compiler's compatibility mode defaults.

Pull requests and merge groups gate integration on affected product behavior,
builds, types, consumer contracts, action policy, and secret scanning.
`test/actions-policy.test.ts` checks that the PR guard and merge-group validation
run the CI fabric contract through the repository TypeScript loader.
Verified evidence can satisfy a repeated check when its inputs still match.
The cold developer loop, CI and release harness tests, simulations, formal
models, and mutation sweeps run on demand. The legacy cold-loop check reports
the integration gate's conclusion because the merge queue still requires all
six check names. Use [HoBo manual verification](../../.github/workflows/verification.yml)
on `main` to dispatch an individual suite. The workflow reads the lane's tool
and dependency requirements before setup. Site, CLI, and Relay typechecks are
also available there, or locally as `mise run site:typecheck`,
`mise run cli:typecheck`, and `mise run relay:typecheck`. The project task
files under `.mise/tasks/` delegate to Turbo and the package scripts. Mise
discovers these files automatically. Adding an orchestration task leaves the
root toolchain inputs intact, so workspace and scripts test selection can stay
impact-scoped. The site uses Astro, the CLI
uses TSRS for its build and TypeScript for its type checks and declarations,
and Relay generates its assets before its TSRS build and Vitest tests, and uses TypeScript for its typecheck.

Fabric invokes `mise run ci:verify` for the PR and merge-group events. The same
planner selects impact-scoped tests and the same executor batches workspace
shards around one prerequisite build. When all scripts-test shards remain, the
executor also builds their combined prerequisite graph once and gives the full
selected list to the existing Vitest and Node test workers. Partial checkpoints
retain the original shard boundaries. The production package gate reuses the
affected Turbo build graph on package-scoped PRs. Changes to sibling pins or
workspace-wide inputs still run the full production build.

Other local verification commands include the following.

- `pnpm run verify:state-machines` for model checks and `pnpm run verify:state-machines:tlc` for differential checking.
- `pnpm run test:scripts --manual` and `pnpm run test:root --manual` for the harness tests classified by the test runners.
- `pnpm run test:ci-parity` for the CI parity scenarios and `pnpm run test:mutation:cd` for Stryker.
- `pnpm --filter @hobo/cli run test:release-integration --project development-ceremony` for the operator ceremony and CLI documentation exercises.
- `HOBO_MANUAL_VERIFICATION=1 pnpm --filter @hobo/cd exec vitest run test/evals/owner-ceremony-smoke.eval.test.ts` for the CD owner exercise.


The npm and GHCR production workflow selects one main revision on its daily schedule. The train gate
shares one checkout and dependency installation for the release-range secret scan, product
root suite, version calculation and image selection. The candidate integration suite tests the same CLI build
that supplies the digest-verified promotion bundle. Package and image publication
wait for qualification in the same run. The independently scheduled site release
has its own freshness, artifact verification, and promotion gates. Main Fabric pushes scan the merged
range without installing the workspace or restoring Turbo.

Workspace model drivers select their direct product readers, while model execution stays
manual. Integration runs the candidate project once on the validation worker. The offline
candidate keeps isolated homes and SQLite setup. The development project retains Wasmtime
setup. Scripts test workers share Node bytecode within each validation job.
Workspace shard batches share one prerequisite build even with a single test worker.
Each remaining shard runs against those build outputs with isolated scratch space
and with Turbo test-result replay disabled. The workspace checkpoint model and the
native Turbo shard fixture cover the build barrier and the worker limit.

The production MCP build consumes the verified CLI image layout. Its narrow
checkout includes the pinned `mise` installer version and lock sidecars so
fallback to a fresh hosted runner can complete preflight. The release sparse
checkout contract and `McpReleaseHandoff` model cover this dependency.

## Validation runner recovery

For a pull request or merge group, CI asks RelayRunner for a fresh runner once
when GitHub reports that the validation job failed without starting any steps.
The retry runs the same validation steps on the same commit. A failed check,
cancelled job, or missing job record fails the gate unless validation succeeded.
`scripts/test/pr-batch-route.test.ts` pins the gate wiring for the retry and
`scripts/test/workflow-job-timeouts.test.ts` pins its shared timeout.
