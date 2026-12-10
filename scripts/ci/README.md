# scripts/ci

Scripts the GitHub workflows under `.github/workflows/` run. Each script's
header comment is its reference; this page collects the ones whose contract
spans several files.

## Playwright on Fabric runners

When a Fabric workspace test shard needs a browser, `ci-runner-preflight`
reuses the pinned headless shell on a self-hosted runner if it is present.
GitHub-hosted and Boat runners, and self-hosted runners missing that revision,
restore or install it. The zip is cached under `actions/cache/restore` and
`actions/cache/save` keyed by the lockfile, ci-runner contract, and install
scripts, then unpacked into `${RUNNER_TEMP}/hobo-pw-browsers` with
`PLAYWRIGHT_BROWSERS_PATH` pointing at that directory. Self-hosted `hobo`
runners can reuse the image-baked browsers under `/opt/pw-browsers`.

## Runtime test reaches

Package tests that load another workspace package through a computed path must
declare that edge in `scripts/checks/test-deps-runtime-reaches.json` so Fabric's
`check-test-workspace-deps` gate schedules the right builds. `owner-ceremony-smoke`
names `apps/relay` at run time and starts `hobo-mcp` without the runner's
`ACTIONS_*` and `TURBO_*` service endpoints (Blacksmith serves a plain-HTTP
Turbo cache on the runner host); `ceremony-explorer` uses the fake Vercel
CLI path and does not register that reach. CD listener tests that reach
`@hobo/camps` are registered there. `apps/cli/test/ci-up-relay.test.ts` joins `apps/ci` and
`apps/relay` from the repository root, so it registers both.
The site catalog (`apps/site/src/lib/examples/catalog.ts`) reads
`examples/try-site/apps` from the repository root, so it registers
`@hobo/example-try-site` and `@hobo/site#test` orders that build first.
The routing-name guard (`scripts/test/routing-name-guard.test.ts`) scans
`scripts`, `.github`, `apps/ci`, `packages/providers/ci` and the `packages/ci*`
and `packages/fleet*` directories.
The Alchemy Rivet queue and bindle messaging live fixtures register their
`@hobo/runtime-core` and `@hobo/runtime-rivet` reaches there.
`rivet-http-wit-queue-live.test.ts` builds its queue component with the WIT
sources and tools under `packages/runtime/wit`, so it registers
`@hobo/runtime-wit#build`. The gate refuses a test file the registry declares
more than once, so each file has a single entry.
The gate holds every package test to turbo's own task graph: a test may load
another workspace package only when turbo builds that package first, through a
`workspace:` dependency of the package or a `<package>#build` entry in the
task's `dependsOn` in `turbo.json`. A reach it cannot model is reported rather
than passed, and `scripts/test/check-test-workspace-deps.test.ts` holds the
repository to none.
The dependent-test planner adds `--passWithNoTests` to subset and shard runs
only when the package's Vitest script does not already declare it.

## Draft pull request CI (Nov 2026)

Pull request workflows listen only on `opened`, `synchronize`, `reopened`,
`ready_for_review`, and `converted_to_draft` (`examples-e2e.yml` also listens on
`labeled` so adding `hobo/e2e` or `hobo/e2e-quarantine` to a ready pull request
can start those lanes; entry job conditions still skip drafts). Converting a
pull request to draft starts a run in the workflow's concurrency group, which
cancels the in-flight ready run, and every job of the new run skips. The first routing job on each `pull_request`-triggered
workflow carries `github.event_name != 'pull_request' || github.event.pull_request.draft == false`, so a draft schedules no runner jobs. Required aggregate gates
(for example `pr-gate` in `hobo-ci.yml`) run only when the pull request is not a
draft; their scripts fail closed if prerequisites were skipped without an
attestation or merge-group PR Fabric reuse. A ready pull request whose gates are
all green lands (through the admin bypass while the merge queue or the runners are
broken); a required failure is fixed in place by a push to the same branch, which
re-runs CI, and the pull request stays ready. `decidePrFabricReuse` treats a green workflow conclusion without an
executed route job or `pr-fabric-tested` artifact as non-reuseable evidence.
Contract tests: `scripts/test/draft-pull-request-workflows.test.ts`,
`scripts/test/pr-fabric-reuse.test.ts`, `scripts/test/merge-group-gate.test.ts`.

## Merge-group fast path (Dec 2026)

The PR impact gate publishes the tested merge commit and tree after a successful
same-repository PR validation. On merge groups it looks up that record using the
resolver and policy from the common ancestor of the queue base and `origin/main`.
The lookup also finds per-lane checkpoints attached to successful runs. It
skips receipts for other checkout trees and can use an older matching receipt
for the same PR head. The gate plans against the merge-group base and can reuse scripts, workspace,
state-machine and release-integration lanes individually when all planned shards
passed in the PR run. Reuse requires an identical tested tree and base tree, a
base in the merge group's history, a matching hosted runner image and Node
version, and workflow and CI code matching the trusted base. For a whole-workspace
merge group, the verifier replays the PR's test selection and requires
whole-workspace coverage. Native Turbo affected mode keeps workspace tests in the
plan because its SCM base may vary. Missing or mismatched records leave the
merge-group plan in place. Older checkpoints cover the original three lanes.
The merge-group validation lane and the live release image contracts run when
selected, regardless of checkpoint availability.

State-machine verification resolves generated workspace imports to their
checked-in source before builds. A cold runner can therefore select the same
verification skills as a warm runner. An unresolved input still selects the
full suite. The gate passes one planned skill list to every shard.
The [impact-gate verification skill](../../.agents/skills/verify-ci-impact-gate/SKILL.md)
checks proof reuse, coverage, sharding, and the conditions for elapsed-time
savings.

The gate uses a mounted pnpm store and a verified dependency layer on
self-hosted runners. A hosted validation job installs from the registry. It
avoids the bulk pnpm archive after run `48101416857` spent about 53 seconds
restoring it and 19 seconds installing. All lane processes share the Turbo
task cache, and trusted jobs can restore archives keyed by OS, architecture,
toolchain lock, and dependency lock. Main seeds those task archives.
The lane report records outcomes after execution. Only complete passing lanes
from successful same-repository PR runs receive durable checkpoints. An
interrupted run can still reuse successful native Turbo task results.
Selected scripts tests use the same file list for planning and execution in a
Fabric job. A missing list falls back to the lane's normal scope check.
The install-free workspace planner expects a nonempty Turbo test graph for a
repository-wide run. An empty or undiscovered graph fails planning.

Fabric runs state-machine verification once per gate and dispatches individual
skills to its worker pool. The runner starts longer skills first using
`scripts/checks/formal-skill-seconds.tsv`, using observed durations from hosted
runs `48107154843` and `48163395449` (attempt 4). The runner test synchronizes the first two fake skills before checking dispatch order, so process startup delays do not change the result. Skill selection, shard membership,
and the report order remain independent of these estimates. Reusable bucket
callers retain separate shards. Formal checks consume the lane's successful
shared build for its explicitly listed packages. Direct invocation still runs
Turbo, as does any check whose package is outside that list.
Fabric runs one workspace build for the test dependencies of all selected
shards. One graph and one partition supply every shard in a batch. After the
shared build succeeds, the shards run concurrently with separate
scratch directories under one runner worker budget. Other Turbo lanes wait for
the batch, and graphs that require non-build predecessor tasks retain the
serial execution path.
The shared build uses the normal Turbo task cache. The parallel test commands
use `--only` to consume that build directly. They obtain reuse through
verified lane checkpoints because Turbo's `--only` test hashes omit build inputs.
The commands package uses the shared build through the same `pretest` helper
as the CLI. Its full Vitest suite is eligible for file sharding, including
when a dependent change triggers the suite, because its compiler fixtures
exercise generated inputs. A direct package test still invokes the build hook.

The release integration lane runs the `release-candidate` and
`development-ceremony` Vitest projects on affected pull requests and merge
groups. The release workflow checks out the exact release revision and requires
the `release-candidate` project before publishing npm packages or OCI images.
That project covers fleet delivery, deployment examples and the Vercel deploy
provider. The simulated owner and provider schedules stay in development CI.
Both jobs run Vitest directly after their Turbo build, so the package script's
local `pretest` hook does not start a second build. When the dedicated config or
its suite list changes, the local test selector runs that config and any other
tests that import the changed inputs.
The scripts-test lane covers the release-version and toolchain fixtures. The
main train still prepares the pinned versioning toolchain and computes the
release version of the selected revision before publication.

The required-check reporter starts all five requests concurrently and waits
for every response. A failed request fails the reporter, even if validation
passed. Failed validation publishes failure for every required name.

The live release-contract shard verifies and installs its host dependencies once
before building its candidates. It builds and verifies the SDK candidate once for
the CLI and MCP images it checks together. Both live contracts still run, and
the shard removes the SDK candidate on exit.
The worker image loader can reuse the published content-keyed image through
the job's existing Docker login for a same-repository PR or merge group.
The release-contract lane runs without a registry token in its environment.

`merge-group-classifier.mts` decides, with no network and no clock, whether a
merge group whose tree differs from the tree its pull request run proved needs
the full fabric or only the **Merge group smoke** job (`turbo run build
typecheck` over the packages `affected-lanes.mts` selects from the group diff).
`pr-fabric-reuse.mts` (`decideMergeGroupPath`) feeds it the compare-API diffs
for `base...head` and `tested...base`, the root config files at both commits,
and the workspace dependency graph from the trusted checkout; it logs one
`hobo-merge-group-path` notice per merge group and writes the route action's
`merge-group-smoke` output. `merge-queue-reuse.mts` refuses to reuse a
merge-group run whose smoke job succeeded, so the push to `main` runs the full
gate. The rules are listed in
[CI performance](../../docs/ci/performance.md). Tests:
`scripts/test/merge-group-classifier.test.ts` (fixture diffs over a fixture
workspace), `scripts/test/pr-fabric-reuse.test.ts`,
`scripts/test/merge-group-gate.test.ts`, `scripts/test/merge-queue-reuse.test.ts`.

## Workflow lint (actionlint)

`actionlint.mts` downloads actionlint 1.7.12 from its GitHub release, checks
the archive against the SHA-256 pinned per platform, caches the binary under
`${XDG_CACHE_HOME:-~/.cache}/hobo-actionlint/<sha256>/`, and runs it with
`-oneline -shellcheck= -pyflakes=` over `.github/workflows`. The
**CI fabric contract guard** job runs it on pull requests. `.github/actionlint.yaml`
declares the fleet's self-hosted labels. It recognizes the repository's
`$/.github/actions/...` local-action syntax, exempts the legacy `paths` filter
in `release-hobo.yml`, and accepts GitHub's `queue: max` setting in the reaper.
Run it locally with
`node --experimental-strip-types --no-warnings scripts/ci/actionlint.mts`.
Tests: `scripts/test/actionlint.test.ts`.

## Routing

`route-runner.mts` is the route job of the six routed workflows. It runs on a
GitHub-hosted runner with nothing installed and imports no package source, only
`runner-routing.mts` and the committed `runnerRouting` in `.hobo/ci.json`. It
reads the routing slip at `refs/hobo/routing-slip` with `contents: read`
(ADR-0181) and picks among every registered fleet pool as equals by measured
free slots and health (`pickEqualCapacityPool`). A `route: boat` request or pin
is treated as `auto`. When no healthy fleet pool has capacity it uses
`ubuntu-24.04`. See [the route action](../../.github/actions/route-runner/README.md).

## Pricing integration gate

The pull request pricing gate allows 60 minutes for dependency installation,
builds and integration tests. It enables the pnpm store cache on cold
self-hosted runners so later runs can reuse downloaded packages. The AWS
simulator job retains its separate 40-minute limit.
Alchemy's isolated adapter fixtures compile the same bounded adapter project
as the package build; the separate domain project is not needed by those
fixtures.
The CLI owner-ceremony smoke fixture passes only its required process settings
and uses a local Turbo cache, so inherited runner endpoints do not enter its
synthetic network.

## Turbo cache prune

`turbo-cache-prune.mts [repoRoot]` runs before the Turbo cache save and uses
Node builtins only, so it also runs after a failed `pnpm install`. It prunes
`TURBO_CACHE_DIR` when set, else `.turbo/cache`. Every entry a `.turbo/runs`
summary from the job names is kept and stamped as used; any other entry is kept
while it was used within `HOBO_TURBO_CACHE_KEEP_DAYS` (default 7) and deleted
after. With `HOBO_TURBO_CACHE_RUN_SHARED=1` and no `remote:` tier in
`TURBO_CACHE`, only entries this job's cache misses wrote are kept. It writes
`save=false` to `GITHUB_OUTPUT` when no cache miss left an entry, and always on a
shared host cache (`HOBO_TURBO_CACHE_SHARED=1`). With no run summaries it
deletes nothing and saves nothing; with an unreadable summary it deletes
nothing and saves. A read-only cache (`TURBO_CACHE=local:r`) is left alone, and
an entry another job's prune removed mid-listing is skipped.

## Main test base

`resolve-main-test-base.mts` picks the base the Main full gate tests affected
workspace packages from on a `main` push: the newest successful `hobo-ci.yml`
push run on `main` whose commit is an ancestor of the pushed commit (from at
most 30 of that workflow's own runs, read within 15 seconds), else the push's
`before` commit, else the pushed commit's parent. A slow, refused or unreadable
answer counts as no green run, never an error. A scheduled run gets no base and
runs repo-wide.


## Routing replay

`routing-replay.mts` measures routing changes against real GitHub Actions
history instead of hand-written queues.

- `capture` records every run in a window with every attempt's jobs
  (labels, `created_at`, `started_at`, `completed_at`, conclusion, runner) and
  each route job's `hobo-ci-route` notice, plus `.hobo/ci.json` at a given
  commit. `--cache <dir>` keeps each GitHub answer on disk so an interrupted
  capture resumes.
- `replay` rebuilds, from those timestamps alone, what each Actions API read
  the route job makes would have answered at any past instant. A run reads
  `queued` while a job of it waits and none runs, as GitHub reports it. At
  each instant production made an external-pool decision, it runs the
  external rung (`selfHostedLadder`) of the working tree, and with
  `--baseline-ref <commit>` the rung at that commit, then replays the reroute
  sweep at each recorded instant a `HoBo CI Fabric` run was requested or
  completed, the events that start it in production (the schedule is left
  out: GitHub barely delivers it).

Ground truth is what the recording shows each label did: a pool with jobs and
no timely pickup in the window is dead. The report counts decisions sent to a
dead pool (recorded, baseline, candidate), the baseline's agreement with what
production decided (the projection's fidelity), stranded-run detection time
and job-minutes, runs the sweep would flag on a live pool, and the admitted
share per health state over 10,000 run ids. A pool with no probe job in the
recording is also replayed with one modelled on a dead pool's real probe
job in the same probe runs, reported separately as `modeledProbes`.

```sh
node scripts/ci/routing-replay.mts capture --from 2026-12-01T17:45:14Z \
  --to 2026-12-01T22:20:00Z --list-from 2026-12-01T15:00:00Z \
  --config-commit e352cc58 --cache /tmp/gh-cache --out recording.json.gz
node scripts/ci/routing-replay.mts replay --recording \
  scripts/test/fixtures/routing-replay/2026-12-01-hobo-arc.json.gz \
  --baseline-ref e352cc58
```

The committed recording is the 2026-12-01 window in which `hobo-arc` (52 jobs)
and `hobo-agent37` (79 jobs) picked up no job; `scripts/test/routing-replay.test.ts`
pins what it measures, so a routing change that sends work back to a dead pool
fails there:

| Measure | Production | Baseline replay (`e352cc58`) | This engine |
| --- | --- | --- | --- |
| External-pool batches sent to a dead pool | 9 of 9 | 8 of 9 (7 of 9 agree with production) | 3 of 9, all `hobo-agent37`, which had no probe; 0 of 9 with its probe modelled |
| Batches sent to `hobo-arc` after its probe stuck | 3 | 1 | 0 |
| Stranded runs the sweep detects (44 recorded triggers, longest gap 37 minutes) | none detected | n/a | 6 of 8 (the other 2 ended first), at most 17.6 minutes after queueing |
| Job-minutes stranded on a dead pool, over those 8 runs | 205 | n/a | 102 with the sweep |
| Runs the sweep would cancel on a live pool | n/a | n/a | 0 |

`replay` also replays every merge-group decision with the merge-group inputs
production used: `hobo-trunk` with `hobo` as a peer, GitHub-hosted idle
measured from the projected queue, and the batch demand read from the
projected workflow history. For each one it reports where production sent the
batch, how many of its jobs waited past `maxWaitSeconds` there and for how
long, and where the working tree would send it, next to what GitHub-hosted did
in the same window (`mergeGroup`).

The 2026-12-04 recording (`2026-12-04-merge-group-hobo.json.gz`, config at
`8915053aa`) is the merge queue in which three `HoBo CI Fabric` batches and
three release batches were sent to `hobo` and `hobo-trunk` on one assumed slot
each while GitHub-hosted was idle:

```sh
node scripts/ci/routing-replay.mts replay --recording \
  scripts/test/fixtures/routing-replay/2026-12-04-merge-group-hobo.json.gz \
  --baseline-ref 8915053aa
```

| Measure | Production | Baseline replay (`8915053aa`) | This engine |
| --- | --- | --- | --- |
| Merge-group batches sent to a fleet label while GitHub-hosted was idle | 6 of 6 | 6 of 6 (5 of 6 agree with production) | 0 of 6 |
| Their jobs that waited past 120 s for a runner | 45 | n/a | 0 on the fleet |
| Job-minutes those batches waited | 680 | n/a | n/a |
| GitHub-hosted pickups within 120 s in the window | 83 of 93 | n/a | n/a |

`--ledger <file>` replays the merge-group decisions against a provider ledger
snapshot (the `refs/hobo/provider-ledger` commit message): its minutes stand
for the month so far, it is observed at each decision, and each label's last
pickup is read from the recording at that time. Without it a metered pool is
refused as `observer-failed`, so Depot and Blacksmith never appear.

The 2026-12-05 recording (`2026-12-05-merge-group-busy-hosted.json.gz`, config
at `5b008fcf4`, with `2026-12-05-provider-ledger.json`) holds run 47452986766,
which was sent to `hobo` on its one idle runner while GitHub-hosted was busy;
the batch fit then ran only while GitHub-hosted was idle:

```sh
node scripts/ci/routing-replay.mts replay --recording \
  scripts/test/fixtures/routing-replay/2026-12-05-merge-group-busy-hosted.json.gz \
  --ledger scripts/test/fixtures/routing-replay/2026-12-05-provider-ledger.json \
  --baseline-ref 5b008fcf4
```

| Measure | Production | Baseline replay (`5b008fcf4`) | This engine |
| --- | --- | --- | --- |
| Merge-group batches on a self-hosted or prepaid label, GitHub-hosted busy | 4 of 4 | 4 of 4 (3 of 4 agree with production) | 0 of 4 |
| Their jobs that waited past 120 s for a runner | 17 (325 job-minutes) | n/a | 0 on those labels |
| Run 47452986766: route and jobs past 120 s | `hobo`, 15 of 15 (268 job-minutes) | `hobo-trunk` | `ubuntu-24.04` |
| GitHub-hosted pickups within 120 s in the window | 149 of 178 | n/a | n/a |

Over the wider 2026-12-04 18:30 to 2026-12-05 00:50 capture (20 merge-group
decisions, same ledger), this engine sends the two 5-job release batches that
fit to `depot-ubuntu-24.04` and `blacksmith-2vcpu-ubuntu-2404` and the 15- and
16-job Fabric batches to `ubuntu-24.04`; with four waves instead of two it
would also have sent a 16-job Fabric batch to Depot's four slots. The cost:
run 47455358091, a Fabric batch that ran 8 jobs on Blacksmith with no job past
120 s, goes to `ubuntu-24.04` too, because the demand is the most jobs a recent
batch ran (15), not the jobs this one will run.

## Merge queue reaper

When an entry leaves the merge queue (a check timeout, a conflict), GitHub
deletes its `gh-readonly-queue/...` branch but leaves that entry's
`merge_group` runs queued. Their jobs keep their place in the fleet's queue,
take each `hobo-trunk` runner that frees up oldest first, and the live
entries' route jobs time out behind them. `merge-queue-reaper.mts`, from
`.github/workflows/merge-queue-reaper.yml` every five minutes and after
each merge-group `HoBo CI Fabric` run completes (GitHub starts scheduled
runs late or skips them under load; a pull request run's completion skips
the job without taking a runner), on a GitHub-hosted runner with `actions: write`, force-cancels every pending
`merge_group` run on a queue branch that no longer exists and is at least two
minutes old. A plain cancel is accepted but leaves a run whose jobs wait for a
self-hosted label queued, so the reaper uses `force-cancel`. A manual dispatch is a dry
run unless `dry-run` is false.

The stranded-run sweep also starts when HoBo CI Fabric completes or when
a merge-group run is requested. An event-triggered sweep skips its five-minute
window after an earlier eligible run in that window succeeds. Scheduled and
manually dispatched runs still sweep regardless of the event history.

## Fleet service release images

`push-release-service-image.mts` publishes the HoBo Fleet service images
: `hobo-fleet-authority`, `hobo-fleet-witness` and
`hobo-fleet-relay`, built from `deploy/release/images/<id>/Dockerfile`.

- The `release-service-images` job of `release-hobo.yml` runs one image per leg,
  one at a time, on the full release train only (an `sdk-v` or `cli-v` tag
  ships none of them).
- The authority and the witness are staged from `@hobo/fleet-authority` with
  `pnpm deploy`, as `hobo-ci-serve` is. The relay's context holds only the
  pinned `iroh-relay`, downloaded and checked against its SHA-256 at staging.
  All three are assembled from the toolchain image without `docker build`
  (see `docs/release/pipelines.md`).
- Each image is exported as an OCI image layout and published as release
  Freight through `hobo deploy`, like the train's other images. The realizer is
  the only thing that pushes.
- The published digest is attested with build provenance and a CycloneDX bill
  of materials by `.github/actions/release-oci-attest` (R18).
- The Freight journal is uploaded as `hobo-service-freight-<id>`, so the release
  tag and the GitHub Release, which read the train's `hobo-release-freight-oci-*`
  journals, do not count these images as part of the train.

`scripts/test/fleet-release-workflow.test.ts` holds the job to this description.

## Release Freight realize

[`create-github-release.mts`](../release/create-github-release.mts) opens release CD with
`releaseWorkflowCredentials`: camps that declare `github-app://<owner>/<repo>`
locators authorize through the workflow job `GITHUB_TOKEN` only when
`GITHUB_REPOSITORY` is set and matches the locator case-insensitively and the
resolver scope is `release-probe` or `cd-realize:<logicalCampId>` (for example
`cd-realize:hobo-release/pages-candidate`, matching pipeline promotion ids;
`releaseWorkflowGithubAppScopeAllowed`).
Pages verification probes use a separate transport from the GitHub provider.
The probe authenticates through the `release-probe` scope and reports healthy
only for a built Pages revision matching the current `gh-pages` head. The
provider receives GitHub's actual build status, so queued and failed builds
are observed instead of being mistaken for missing builds and requested again.
Blocked release verdicts and `::error::` lines use
`releaseFreightLogFragment` from `@hobo/cd-core/reconcile` (`@hobo/redaction`
detectors, fail closed) before aggregation or logging.
`announceVerdict` keeps resolver codes (`releaseFreightVerdictCodesForAnnounce`)
and structured GitHub Pages refusal detail on `::error::` lines instead of
`blocked (none)`. The `Record and promote the Pages candidate` step of `release-hobo.yml`,
and the stable job's `Promote the Pages stable channel` step, pass
`GITHUB_TOKEN: ${{ github.token }}` so Pages realize uses the job-scoped
token with `contents: write`, not `secrets.GITHUB_TOKEN`. The `release-contract` job builds those workspace
packages (`RELEASE_CONTRACT_SCRIPT_BUILD_FILTERS` in
`scripts/lib/release-contract-script-build.mts`) before its vitest list so sparse
checkouts can load release diagnostics from the compiled `@hobo/cd-release` package
and compare the broker and core delivery policies using the built broker package.
The
main-gate **Verify agent plugin attestation** step passes the job
`GITHUB_TOKEN` (`github.token`) into `agent-plugin:check --verify-attestation`.
That check shells out to `gh`, which the Agent37 runners do not have on PATH (Fabric
47142010641 failed with `spawnSync gh ENOENT`), so the step before it installs a
checksum-pinned `gh` 2.106.0 when none is present.
Hermetic checks live in
[`scripts/test/release-freight.test.ts`](../test/release-freight.test.ts).
Page and OCI realize behavior is documented in [`apps/cli/CD.md`](../../apps/cli/CD.md).
While holding the Pages publish slot, the stable job verifies that `gh-pages`
still names its exact candidate source before promotion. A superseded or
unverifiable source fails the job so it cannot report a stale promotion as passed.
If dependency-layer materialization times out without a complete decision, the
recovery action checks the pnpm store again and installs only when it is warm.
A GHCR blob transfer that receives no bytes for 45 seconds (`BLOB_STALL_MS`) is aborted and retried, up to three attempts (`BLOB_ATTEMPTS`) inside the seven-minute budget, so one stalled redirect no longer spends the whole budget (Fabric 47142010641 timed out after 421 s at `registry-blob`).

The composite materialize step wraps `materialize-ghcr-deps-layer.mts` in a shell
`timeout` derived from `HOBO_CI_DEPS_MATERIALIZE_BUDGET_MS` plus 90s headroom
(capped at 1140s, below the 20-minute job limit). The script logs stage transitions
and 30s heartbeats (`deps materialize stage=…` / `heartbeat`) so a stall names the
active step; concurrent trunk `docker pull` calls serialize on a host pull lock.

Every sparse cone that runs root `pnpm install` (S0 `S0_SPARSE_PATHS`, `RELEASE_SPARSE_PATHS`,
`RELEASE_PAGES_SPARSE_PATHS`, `TS_AUTOCODE_SPARSE_PATHS`) includes the `patches` cone, because
root `package.json` `pnpm.patchedDependencies` points there and pnpm fails with `ENOENT` on a
missing patch file. `pnpmPatchFiles` in `scripts/lib/release-sparse-cone.mts` reads those paths for
the cone contracts.

Pages release sparse checkout lists directory cones only in `RELEASE_PAGES_SPARSE_PATHS`
(including `src` for the gh-pages deps checkout-key path and `examples` for
`examples/browser-runtime/wit/station.wit`); `hobo-checkout` routes
nested file paths through `sparse-checkout add`, not cone `set`. The release-pages job also
passes `RELEASE_PAGES_MATERIALIZE_PATHS` so blobless checkouts always run
`sparse-checkout add` plus `git checkout HEAD --` for `examples/browser-runtime/wit`
(even when a reused runner worktree already has the path), verify `station.wit` matches
`HEAD` by blob id, log `ls -la` on the wit tree, and fail closed when the file is absent,
empty, or stale. [`build-release-site-prebuild.mts`](../release/build-release-site-prebuild.mts)
re-runs the same assertion against `HOBO_RELEASE_CHECKOUT_REF` immediately before turbo
builds site `examples:runtime`. [`build-browser-wit-runtime.mts`](../../apps/site/scripts/build-browser-wit-runtime.mts) copies the wit tree
into a workspace-local work root (`.cache/browser-wit-componentize/`, then `realpath`), not `os.tmpdir()`,
and passes `station.wit` inline as `witWorld` to `componentize-js` before componentize. [`browser-wit-componentize-diagnostics.mts`](../lib/browser-wit-componentize-diagnostics.mts)
logs `componentize-js` / `preview2-shim` resolution, `TMPDIR`, `/tmp` mount metadata, runner identity,
and container hints on the release path. Host `readFile` on sandbox `station.wit` passing while
componentize fails indicates a **host vs WASI/preview2-shim view mismatch** (not only sparse checkout:
#2995–#2997 still materialize and byte-compare before componentize). PR job
`release-pages-browser-wit-smoke` on the **`hobo`** runner runs
[`build-release-browser-wit-on-runner.mts`](../release/build-release-browser-wit-on-runner.mts) — the same
`examples:runtime` script Pages publish runs (the site's `astro build` runs it from an
`astro:build:start` hook, sharing the examples catalog with page generation), without pushing gh-pages.
The smoke purges `apps/site/public/examples/runtime`, sets `HOBO_BROWSER_WIT_FORCE_COMPONENTIZE=1`,
and requires `.cache/browser-wit-componentize/componentize-proof.json` after build (cold
componentize, not a verified runtime cache hit). Spawn results fail closed on `error`,
`signal`, or non-zero `status` (`spawn-sync-fail-closed.mts`).

`apps/site/src/lib/examples/catalog-contract.ts` parser helpers accept `JsonValue | undefined` so
root `typecheck:root` can follow imports from `apps/site/scripts/build-browser-wit-runtime.mts`.

[`ensure-ci-worker-image.mts`](ensure-ci-worker-image.mts) materialize and digest
resolution contracts are exercised in
[`scripts/test/ensure-ci-worker-image.test.ts`](../test/ensure-ci-worker-image.test.ts).
Release `--resolve-digest` pins the worker only when `docker image inspect` lists
exactly one matching `RepoDigests` entry for `ghcr.io/<repo>/hobo-ci-worker@sha256:<64 lowercase hex>`.
The publisher gives a confirmed manifest up to nine minutes to pull. If a tag
pull is killed after layers have already been fetched, leftover extraction is
resumed for 150s before the digest is pinned; a stall with no downloaded layers
does not resume. When that confirmation starts at or past the deadline, the
digest pull uses the same 150s extract budget rather than a one-second clamp.
It rebuilds only when both the manifest inspection and pull explicitly report a
missing image; timeouts and network errors stop the publisher without
overwriting the tag.


## SDK release artifacts

SDK staging validates the runtime workspace dependency closure before building
or packing. Runtime grounding and SQLite internal dependencies are transformed
first and included with their licenses. Every remaining runtime, peer, and
optional workspace dependency must belong to the SDK publish train; otherwise
staging stops before producing a tarball.
`@hobo/runtime-componentize` is in that train because the published CLI depends on it,
so it is public; `pnpm run ship:gap-closure` accepts it while
`deploy/release/npm-scope-map.json` gives it a published name.

Packages stage and pack in up to four isolated workers, with a serial fallback
when a package declares a pack or prepare lifecycle script. The manifest keeps
the SDK allowlist order, and the clean-install acceptance verifier still runs
before the artifacts are accepted.

Published SDK package manifests use public package names, and staged SDK imports
are rewritten to match. OCI app staging provides workspace-name links for app
packages that still use workspace names.
The clean-install acceptance compares scaffold and codegen files from the
packed CLI with the workspace CLI after mapping `@hobo/` to `@hobo-labs/` on
both sides, so the intended scope rewrite is not reported as drift.
Its Turbo builds honor the runner's `HOBO_TURBO_CONCURRENCY` memory limit.
The staging test checks the configured-store fallback with no package manager on `PATH`.


The SQLite SDK includes backend-routing and Fleet implementation code and their
license notices in its tarball. Shared journal errors come from `@hobo-labs/core`,
so a separately installed backend-routing package and the SQLite bundle use the
same constructor when they resolve the same core version.

## CI/CD gauntlet

Run `node scripts/ci/measure-cicd-gauntlet.mts evidence.json` to measure from
CI workflow creation through the last CI or CD workflow or job completion.
The limit is strictly less than 600 seconds. The process exits 1 when the
recorded evidence does not pass and 2 when the input is unusable.

The input combines GitHub Actions run and complete job API responses under
`ci` and `cd`. See `scripts/test/fixtures/cicd-gauntlet/` for captured
examples and the configurable deployable job requirements. Include the
`workflow_run` event for each CD run: it must identify the CI run, SHA and
attempt. Inside Actions, the current CD run reads its event from
`GITHUB_EVENT_PATH` and does not print the event payload. Matching SHAs and
timestamps alone do not prove causality. A CD run cannot pass while it is still
running; retain the event evidence and analyze it after the run completes.

A passing result requires evidence for a warm cache globally and for every
configured deployable. For a public OCI image, provide its SHA-256 digest,
evidence of an anonymous manifest digest check, and evidence that every
referenced config and layer blob was retrieved and verified. For a deployable
without a public OCI image, explicitly set `publicOci.required` to false and
supply a reason. Job success alone never verifies public registry availability.
Cache and registry evidence are supplied by the caller; this tool does not
perform the registry probes or independently verify deployment health. OCI and
Docker manifest indexes may provide each child under `publicOci.manifests`
with its digest, exact manifest text, HTTP status and anonymous-access flag.
Every referenced config and layer in `publicOci.blobs` needs its digest,
independently observed digest and size, HTTP status and anonymous-access flag.
The verifier hashes manifest bytes, checks descriptor sizes and the supplied
blob observations, and requires at least one runnable image. Digest-only records
without measured sizes fail closed and must be recaptured. Attestation
manifests are verified too; they do not count as a runnable image. It rejects
duplicate evidence, unsupported media types and excessive graph depth or size.

Captured inputs are historical snapshots. Before promoting a champion, check
the current target branch SHA and refresh the corresponding run, job, trigger,
cache, and registry evidence. A fixture or earlier successful run does not
establish that a later revision is current or working.

## Runtime SDK grounding

`vendor-runtime-grounding.mts` provides synchronous staging helpers that retain the runtime package’s original grounding implementation and declarations under its own `dist` directory. The helpers copy its MIT license, preserve shared module identity, declare the grounding implementation’s TypeScript dependency, and reject unexpected dependency or import changes. The WIT runtime primitives are exposed through the `@hobo/runtime-wit/runtime-primitives` type subpath.


## Pages release observation

The GitHub Pages provider reads the actual build state while the release
verification probe independently requires an authenticated, completed build
of the current Pages branch head. Queued or building releases remain pending
without requesting another build, and missing credentials fail verification.
After convergence, each Pages channel uses a 12-second verification window.
It requires at least two successful authenticated observations, polled at
five-second intervals, and fails qualification if a sampled probe fails.
The 14-minute progress deadline still covers slow GitHub build convergence.

If GitHub temporarily reports an older completed build after a new build is
requested, the provider can request another build on each reconciliation until
the latest-build endpoint catches up. The resolver does not currently persist a
pending request across controllers or restarts. Verification still requires a
completed build of the current branch head.

## CLI SDK bundling

The [`bundle-cli-sdk.mts`](../release/bundle-cli-sdk.mts) prepares the CLI library
bundle with public SDK imports left external. It checks the pinned training source,
workspace import graph, computed imports, asset paths, and bundled MIT licenses before
recording source, output, and asset hashes in `BUNDLE-PROVENANCE.json`. Starter
`.gitignore` files are committed as `.gitignore.tpl`, so npm retains them and the
renderer restores their intended names; the bundler refuses a starter that has a
plain `.gitignore` or lacks its template. [`bundle-cli-sdk.test.ts`](../test/bundle-cli-sdk.test.ts)
checks these guards and the packed asset inventory on Node 22. SDK staging invokes
the declaration and JavaScript helpers before packing. These helpers do not change
the protobuf, CUE, or PACT checks.

The OCI image entry point reads the SDK artifact manifest without loading the
SDK bundler, so a clean runner can install its dependencies before bundling.

The CLI declaration helper copies the workspace dependency closure into an isolated
TypeScript project. It preserves public SDK alias imports, rejects undeclared external
imports and type references, compares exported names, and typechecks the result. Its
generator is pinned to 9.5.1 for Node 22 compatibility. `run-cli-sdk-bundle.mts` lists
`@hobo/identity-core` with the other vendored declaration packages because `@hobo/cd-core` exports
types that reference it. The staging runner records declaration source and license hashes
along with the final declaration hash, and the synchronous staging wrapper propagates
any failure before packaging.

SDK staging runs `verify-cli-sdk-artifacts.mts` before returning a manifest.
The verifier checks the exact SDK allowlist, source and license provenance,
every shipped CLI output, and a clean consumer installed from a loopback-only
registry. The consumer imports core by its published package name and checks
missing-pricing denial, a supplied model with a held SQLite budget reservation,
and denial when another reservation exceeds the budget using the staged broker
and pricing packages. Its allow proof binds the quote digest, as live admission
requires. It also checks the reported admission path and provider
model coverage. Failure removes the
manifest so a previous or incomplete run cannot
be published. The offline acceptance disables third-party lifecycle scripts
while repacking test dependencies; it does not replace verification of a
normal lifecycle-enabled npm installation.

The OCI image input key includes SDK bundling helpers for the SDK image. The CLI
image key also depends on the SDK image key because CLI staging installs its npm
artifacts. The MCP release job requires the verified CLI layout for the current
revision and version. Its image inherits the CLI filesystem layers and changes
the OCI metadata and entrypoint. It runs the same live image configuration and
version checks before handing off the layout for publication. The SDK artifact
and workspace dependencies are needed when building the CLI image. A cached
Docker candidate is reusable when its identity is present in the verified
handoff. The loader checks the identity of newly loaded images before retagging.

SDK artifact staging rewrites mapped `@hobo/*` module specifiers in staged
JavaScript, declarations and `runtimeModule` defaults to their public npm
names, and adjusts source-map columns. Ambiguous `require` bindings and
unsupported source-map references fail staging. Unmapped workspace dependencies
still require independent publication or bundling.
Staged manifests declare the public dependencies used by rewritten imports without
installing duplicate workspace aliases, preserving shared module identity. The CLI bundle verifies
its recorded output hashes before rewriting and records the new hashes afterward.

## Composite action lint

`pnpm run actions:lint` walks `.github/actions/**/action.yml` and rejects
composite steps that set workflow-only fields such as `timeout-minutes` (use a
shell `timeout` instead) or `continue-on-error: ${{ ... }}`. Job timeout and
retry policy belong on the workflow job, not inside the composite. The composite
field walk parses `yaml` AST nodes in `scripts/checks/lint-actions.ts` via
`lintCompositeStepFields` before matching unsupported step keys.


`scripts/test/routing-capacity.property.test.ts` holds fast-check properties for the routing ladder, written against `selfHostedLadder` and `pickEqualCapacityPool` only: a usable pool with an idle runner is never starved, a down or stuck pool never gets a job, the ladder answers "no self-hosted pool" only when none is eligible, shares are proportional to free slots whatever the pool order, and two regressions (the 4b6fabb07 cold-fleet zero-capacity outage and the hobo-arc stuck probe).

Routing tests that model a fleet must supply an explicit runner list (`{ total_count: 0, runners: [] }`) for `/actions/runners`; an unreadable page is treated as one unknown slot per non-down pool, matching production where the route token cannot read it.

`scripts/ci/pick-job.mts` is the job matcher the box-side pool controllers (the local runner, `boat-overflow.sh` and the Agent37 controller) call instead of hand-written jq filters. It reads queued jobs as JSON lines on stdin; `pick` and `count` apply `jobEligible` from `scripts/ci/pool-routing.mts` (label set, single-label rule, name exclusions, minimum age), and `starved --free N --eligible N --ticks N` prints `STARVED_WITH_CAPACITY` and exits 3 when a pool has had free slots beside eligible work for two ticks without a launch. The `verify-ci-pool-routing` skill model-checks this as `WorkConservation`.

`scripts/ci/pool-routing.mts` also holds the pure pool-health classifier (`classifyPoolHealth`: an unreadable jobs page or a provider ledger older than 3 hours is down; a job refused at runner setup is never a pickup), the metered capacity rule for Blacksmith and Depot (`meteredSlots`: `maxConcurrency` less running jobs while the ledger shows included minutes, else zero) and the completion estimate (`estimateCompletion`: pickup latency, cold start and the queue ahead, plus run time). `eligiblePools` keeps the cheapest price class with an admitted free slot (fleet and box are free; Agent37, Boat, Blacksmith and Depot are prepaid), then proven pools, then the least fresh estimate, and shares what is left by free slots. `fleet-probe.yml` sends Blacksmith and Depot a no-op job every six hours so a dead provider leaves evidence without spending the included minutes every five minutes.

Selected tests clear `NODE_OPTIONS` before starting child processes. When Node must use the environment proxy, set `NODE_USE_ENV_PROXY=1`; Turbo passes this opt-in and the proxy variables through to test tasks.
