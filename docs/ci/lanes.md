---
type: Maintenance Note
title: "CI lanes"
description: "How Fabric plans and runs pull-request and merge-group checks."
tags: [hobo, ci, lanes, performance]
---

# CI lanes

Every check a pull request or merge group needs is a **lane**: `scripts/ci/lanes/<id>.sh`
plus `scripts/ci/lanes/<id>.json`. `scripts/ci/ci-lanes.mts` plans, runs and gates them.

- **Plan** (`ci-lanes.mts plan`) selects lanes by event, changed paths, reusable evidence when
  supplied, and optional scope scripts. With an unknown base, it plans every eligible lane.
  The planner still groups lanes for callers that use bucket jobs.
- **Fabric** uses one `PR impact gate` runner, selected by RelayRunner's dashboard order.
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
  Reporter routing starts when the workflow starts. Publication still requires the validation result.
  After checkpoint verification, Fabric reports the execution estimate for the actual lane list.
  It accounts for the serial chain, the workspace batch, and the independent worker pool and
  warns when the estimate alone reaches one minute. Runner setup and reporting add time.
  Pull-request validation has a 90-minute limit so broad changes can finish all selected lanes;
  merge groups retain 40 minutes within their 45-minute queue deadline. Runs 48128680996 and
  48129601262 reached the previous PR limit while still testing.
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
  `@hobo/iac-alchemy-rivet` suite, whose WIT queue live test needs `@hobo/runtime-wit` built (one entry in `scripts/checks/test-deps-runtime-reaches.json`), and the rest of the cone),
  and `pricing-models` two halves of its model list. Each pricing-model shard runs
  its assigned checkers concurrently, divides its worker budget by the number of
  shards, uses the pinned model checker, and gives each checker its own scratch
  directory. The worker pool passes checker paths as arguments and suppresses
  empty batches. A failing checker fails the shard after the pool finishes.
- **Run** (`ci-lanes.mts run --lanes=a,b:0`): a bucket job checks out, runs preflight (tools are
  the union the lanes ask for), restores the Turbo cache and installs once, then runs its lanes:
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
- **Gate** (`pr-gate`, the required `PR impact gate`): no repository code, on its relay's label. It
  fails unless the route job succeeded and every planned bucket job succeeded (a bucket job fails
  when any of its lanes fails), then reports its own result under the required check names the
  lanes replaced (`CI runner image (mise oci)`, `CI fabric contract guard`, `Secret scan`,
  `artifact signing and install verification`, `hobo dev cold loop (offline <=60s)`). It runs on `!cancelled()`, not `always()`: a run that a newer push cancels skips its gate instead of queuing it on a runner, which would hold the run's concurrency group and leave the newer run pending. `Main full gate (finish)` uses the same guard.

Only `hobo-ci.yml` runs on `pull_request` and `merge_group`: the route job plans the lanes, then
`lanes` (a matrix of buckets sized to the ten-minute budget, one for most changes),
`lanes-privileged` (only when a lane needs more than read access) and `pr-gate` run, each after
its relay: three routed jobs for a typical change, more only when the lane time would otherwise pass ten minutes. The sidecar workflows (actions lock, pricing,
pricing release, ts-autocode release, fleet enrollment, dev environment smoke, examples, the
release PR checks) keep only their push, tag, schedule and dispatch triggers; their PR checks are
lanes. The lane jobs use the Turbo cache without the stored Turbo token, like merge groups and
fork pull requests already did.

CLI, CD core and commands suites use Vitest file shards when their estimated runtime
warrants it. Every shard receives a distinct `--shard` index, and subsets pass the
same selected file list to each index. CLI Vitest shards balance files using
checked-in duration estimates with a small default for unmeasured files. The commands
suite retains full coverage for workspace dependency changes. Package tests with
custom commands remain unsplit.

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
within the shard. Coverage runs retain the caller's cache settings. The
static release contract tests (`RELEASE_CONTRACT_TESTS`) run
only here: any changed file matching the `release-contract` lane's `paths` selects all
of them, and the `release-contract` lane keeps only the live OCI image contract
against the images it builds.

## Validation runner recovery

For a pull request or merge group, CI asks RelayRunner for a fresh runner once
when GitHub reports that the validation job failed without starting any steps.
The retry runs the same validation steps on the same commit. A failed check,
cancelled job, or missing job record fails the gate unless validation succeeded.
`scripts/test/pr-batch-route.test.ts` pins the gate wiring for the retry and
`scripts/test/workflow-job-timeouts.test.ts` pins its shared timeout.
