---
type: Maintenance Note
title: "CI lanes"
description: "How Fabric plans and runs pull-request and merge-group checks."
tags: [hobo, ci, lanes, performance]
---

# CI lanes

Every CI path has one end-to-end target of **under five minutes**. Start the
clock at creation of the triggering run. Stop when its last required result
is available, including any required downstream workflow. This covers PRs,
merge groups, main, dispatches and scheduled promotions. Runner waits, setup,
retries and reporting consume that same budget. Parallel jobs overlap on the
clock. For example, two consecutive three-minute jobs take six minutes even
if both succeed. Job timeouts bound failures, and lane estimates size buckets.

Edit the shared AWS, Cloudflare and pricing path lists in
`scripts/ci/provider-paths.mts`. Run `node scripts/ci/provider-paths.mts --write`
and commit the changed lane JSON and workflow YAML together. `pnpm actions:lint`
checks for drift. It also refuses a provider lane file in any other layout, so run
the same command after editing one by hand, its `downloads` list included. Keep pricing's push-only composition input, its different lane
script patterns and the final model exclusions in their original order.

CI scope and local builds read package directories and dependency fields through
`readWorkspaceInventory` in `scripts/lib/workspace-packages.mts`. The build
planner adds Turbo build edges and filters external and self dependencies.
Keep test fixtures that refer to package directories as literal current paths
so dependent-test selection can discover those references before installation.
A test that reaches a repository file through `repoPath(import.meta.url, ...)`
from `@hobo/repo-root` is read the same way: dependent-test selection joins the
call's string arguments into a path from the repository root, and
`lint:test-deps` joins them after a computed root, as it does for `join`.
A nested build output such as `cli/dist` requires the complete directory path.
A reference to `cli` alone does not load the compiled project.
Scoped installs for CLI tests also include the `hello-bindle` example and
`@hobo/cd-vercel` Yard workspaces, whose package links are needed when those
tests copy the Bindle or load the Yard source. The `hobo-mcp` TypeScript
Bindle test reaches the same example only through a path it assembles, so it
declares `@hobo/example-hello-bindle#build` in
`scripts/checks/test-deps-runtime-reaches.json` for `lint:test-deps`.
`lint:test-deps` fails on an entry whose file no longer reaches another
package, so remove the entry in the change that removes the reach. The composed
Rivet fixture has no entry: it fences the bundle it deploys rather than workspace
`dist/` files.

For changes to the acceptance, hosting evidence and Vercel credential
workflows, review each workflow diff before updating the matching SHA-256
digest in `scripts/checks/lint-actions.ts`. For action pin updates, keep the acceptance
workflow and its installable `hobo-ci-smoke.yml` template in sync.
Update `.github/action-pins.env` and `scripts/checks/action-pin-allowlist.json`
after verifying the release tag against the upstream commit. Run `pnpm actions:lint`
to check the recipes and `scripts/test/action-pin-allowlist.test.ts` for offline coverage.

A job must hold the permissions its scripts' GitHub writes need. Each write names
what it writes to (`writes: "pull request"`, `GithubWrite` in
`scripts/ci/ci-health.mts`); a comment on a pull request needs `pull-requests: write`
even though its path starts with `/issues/`. `scripts/checks/workflow-write-permissions.mts`
follows each job's `run:` steps, local actions and shell scripts to the scripts they load
and refuses a job without the permission, or a write that names no target. The pull
request gate runs it on every change, and `pnpm actions:lint` includes it. It trusts
the named target, skips a script that is only imported although it can run by itself,
and does not follow `pnpm run` scripts, `gh`, `git push` or writes made from `packages/`.

A secret never goes on a command line, where process listings show it.
`pnpm actions:lint` refuses a workflow, composite action or `scripts/` shell
script that expands a token, secret, password, API key or credential variable
as an external command's argument, or interpolates `${{ secrets.* }}` or
`${{ github.token }}` into a script instead of mapping it to a step `env`
variable (`scripts/checks/secret-arguments.mts`). Pass the value on standard
input (`printf '%s' "$TOKEN" | docker login --password-stdin`), as a header
file (`curl -H @<(printf 'Authorization: Bearer %s\n' "$TOKEN")`) or in the
command's environment. `node --test scripts/test/secret-arguments.test.ts` covers
the check offline.

The GitHub Actions provider shares the file partitioner used by the CLI.
Refresh `scripts/ci/actions-shard-seconds.json` from successful provider runs
when its slow files change. The full suite weight comes from job 151403363836.
Each slice uses the provider's normal isolated and shared projects.

Aim for under three minutes of workspace tests. For a CI/CD path with captured delivery
evidence, `scripts/ci/measure-cicd-gauntlet.mts` checks the full interval.
Report before-and-after wall times on comparable inputs and cache states.

Workflow tests that exercise one recipe use `lintActionsRepository` on a
temporary workflow directory. The full `actions:lint` command also checks
generated paths from the repository root.

`actions:lint` also settles each workflow's `needs` graph with
`scripts/ci/job-results.mts`. It reports a job that needs a skippable job
without `!cancelled()` or `always()`, a job that reads `needs.X.outputs`
without `needs.X.result`, and a required-checks gate that does not run with
`always()` or misses a `needs` result.

The scheduled and manual Examples E2E workflow simulates the fixture with
the TypeScript loader and its platform binding. It uses the root lockfile
through `scripts/ci/locked-tools.mts` and skips publishing a pnpm store.
Run the workflow manually to verify the contract, assertion and cleanup.

On main pushes, the hosted lint publisher selects Biome, Oxlint and its
plugin API from the root lockfile. The temporary project in `.tmp/lint-tools`
keeps the locked package integrity hashes and dependency snapshots intact.
A frozen pnpm install puts those tools and their platform binaries in the
root `node_modules` for the existing lint command and cache fingerprints.
Fleet runners keep using the mounted layer.

The AWS and Cloudflare checks compare the push base with the first parent
before applying the PR planner's scope rules. The provider suites do not
consume the root typecheck build dependencies in `turbo.json` or the bodies of
the existing `actions:lint`, `test:root`, `test:scripts`, `typecheck:root`
and `typecheck:skills` commands. Changes confined to those inputs can skip
provider setup and tests. Adding or removing a script, changing other manifest
fields, unreadable inputs or another matching path keeps the affected suite.
Root validation and release checks still see the full diff.
AWS and Cloudflare yard Vitest settings run the full owning suite and
any direct readers. Changes confined to those settings, yard READMEs,
private provider tests and known AWS test helpers do not exercise pricing.
A companion AWS emulator workflow edit keeps AWS validation. Production,
shared, missing or unknown inputs retain normal routing.

Keep an existing scoped install, including the narrower Rivet test graph.
When the planner would install the full workspace for an isolated pricing
PR worker, use its Turbo targets to select the required packages. Changes
to IaC, package manifests, dependency locks and Turbo configuration disable
this fallback. Multi-lane workers plan for all their checks together.

The three provider lanes share the setup, cache and scope inputs. Their
frozen installs select the lane's build roots, their transitive dependencies,
the root tools and prepare prerequisites. The workerd type check also
reads dispatcher source through its external routing test, so it includes
the dispatcher dependencies even without a Turbo build filter. Hosted jobs skip the full pnpm
store archive. A matching mounted layer still wins on the fleet.
Successful hosted pushes to main publish new Turbo results under Fabric's
main-build prefix, separated by platform, architecture and lock hash.
The provider job name keeps concurrent writes distinct. PRs can read these
seeds without publishing to the main cache.
The action alone does not select the separate live database checks.
Manual dispatches and failed probes run the full lane. So does any push
whose base cannot be verified as the first parent of the checked-out head.

Every check a pull request or merge group needs is a **lane**: `scripts/ci/lanes/<id>.sh`
plus `scripts/ci/lanes/<id>.json`. `scripts/ci/ci-lanes.mts` plans, runs and gates them.

- **Plan** (`ci-lanes.mts plan`) selects lanes by event, changed paths, reusable evidence when
  supplied, and optional scope scripts. With an unknown base, it plans every eligible lane.
  A matched provider lane (`pricing-gate`, `aws-emulator`, `cloudflare-workerd`,
  `cloudflare-container`) then runs only when `scripts/ci/provider-scope.mts`
  finds that the diff reaches its suites: a workspace its script filters, an
  entry file it names, a lane input outside every workspace, or the locked
  dependencies of those workspaces. A scope that fails plans the lane. The
  provider workflows on `main` keep their path filters.
  The PR coordinator uses the same native Node as range materialization to
  plan before tool setup. A split plan checks runner binding and delegates
  tool setup to the workers. Local PRs, retries and every matrix worker keep
  full preflight. Merge groups preflight before checking runtime-bound receipts.
  The evidence job loads preflight and its pinned sjq installer from the sparse
  checkout of the tested merge so it can avoid a second repository download.
  The planner still packs lanes into buckets, which the jobs below run in
  order inside their own validation steps; no reusable workflow runs a bucket.
  The checks the retired `lane-bucket.yml` `lane` job ran now run as lanes or
  `hobo-ci.yml` steps: the offline sibling-pin check
  (`bootstrap-siblings.mts --status --offline`) is the `pins-status` lane,
  selected when `tools/pins/siblings.json`, `.gitmodules`, a gitlink or the
  pins scripts change. `scripts/test/pins-wiring.test.ts` lists the seven
  repository programs that job ran and fails when one is no longer run by
  `hobo-ci.yml`, its composite actions, `ci:verify` or a pull request lane.
  Release integration follows the runner fleet's delivery module and hosts file
  through the two CLI loaders used by the release candidates. Missing fixtures,
  new computed imports and other entry points keep the conservative fallback.
- **Runners a pull request may hold.** The account runs at most 20
  GitHub-hosted jobs at once. In `hobo-ci.yml`, pull request jobs on an
  `ubuntu-*` runner share 15 job-level concurrency groups: ten for validation
  (`hosted-pull-request-0` to `-9`, picked by the last digit of
  `github.run_number`, or by the part number for `validate-parts`) and five
  for the gate and the probes (`hosted-pull-request-gate-0` to `-4`). Five
  runners always stay free for merge groups, releases and monitors, and
  usually nine, because a gate runs for seconds. A job waits for its slot
  without holding a runner, and nothing is cancelled to make room. A job keeps
  its slot while it waits for a runner, so a single gate slot let one waiting
  gate hold back every other pull request. Runs that start one after another
  take the slots in turn, and a re-run keeps its run number and so its slot.
  The cost is that two runs whose numbers end in the same digit validate one
  after the other even when another slot is free. `queue: max` holds 100
  waiting jobs per slot; GitHub cancels any beyond that, which fails the gate,
  so push again or re-run the job. Jobs on another provider's runner are not
  capped. The [runner share
  model](../../.agents/skills/verify-ci-queue-recovery/VERIFY.md) states what
  is proven, and `scripts/test/ci-fabric-concurrency.test.ts` ties it to the
  workflow. Nothing caps merge groups, releases and monitors against each
  other: while the queue keeps rebuilding many groups, a monitor can still
  wait.
- **Jobs** in `hobo-ci.yml`:
  - `validate` ("Validate planned checks", or "Main integration" on `main`)
    plans with `scripts/ci/workflow.mts distribute`. It runs a focused plan
    itself, or outputs `groups` and `indexes` and stops.
  - `validate-parts` ("Validate group N") is a matrix with one worker per
    group on a 4-CPU relay. Each worker uploads `validation-part-N`. Its relay
    runs whenever `validate` succeeds with groups, even when another job up
    its `needs` chain was skipped.
  - `validate-docker` ("Validate Docker lanes") runs the plan's Docker lanes
    (`needs.docker`) when `validate` did not. `validate` and
    `validate-parts` ask the relay for `os: linux`, which the box's
    Docker-less just-in-time pool can answer. A pull request whose `validate`
    landed on a GitHub-hosted runner and does not split runs its Docker lanes
    there, beside the others, so it waits for a slot once. In every other case
    (a box, a split, a merge group) `validate` leaves them out and names them
    in its `docker-lanes` output. The step that leaves lanes out writes that
    output: `distribute` when it splits, `ci:verify` otherwise. A merge group
    that reuses a pull request's evidence never runs `distribute`, and still
    gets its Docker lanes. The split and its merge-group rule see only the
    lanes without Docker. While a merge group is
    active, a pull request splits only when queued and running jobs plus its
    groups fit in 15 of the 20 hosted runners. A run that GitHub counts but does
    not list counts as one job; an unreadable count, or six or more runs in
    either state, keeps the pull request on one runner. Counting reads one jobs
    page per run, so that limit also caps it at eight reads of the shared GitHub
    allowance. `relay-validate-docker` runs when
    `docker-lanes` is not empty and asks for `github: ubuntu-latest` alone,
    which only GitHub-hosted runners answer. The job reuses the validation
    steps with `HOBO_CI_DOCKER=only` (`scopeLanes` in
    `scripts/ci/validation-pool.mts`), refuses to run when its Docker lanes
    differ from the planner's or `HOBO_CI_DOCKER_LANES` is padded (only an
    unset or empty value means `[]`), and uploads `validation-part-docker`, which
    the gate checks with the split's receipts. It starts after `validate`
    finishes.
    `scripts/test/local-pool-docker-jobs.test.ts` derives each Docker lane's
    jobs and relay request from `hobo-ci.yml` and the planner.
    A test that imports `testcontainers` runs only in a Docker lane: the
    lane exports an opt-in such as `HOBO_DOCKER_LANE=1` and names the file
    with its package's `--filter`, and the suite runs only when that
    variable is set, so a workspace shard never starts it, even on a runner
    that has Docker. `scripts/test/testcontainers-lanes.test.ts` fails on a
    suite that no Docker lane runs, one that no lane opt-in gates, or a
    non-Docker lane that runs one. `pinned-images-docker` runs the pinned
    Postgres suite in `@hobo/ci-gh-actions`, which pulls the catalog digest
    on the runner's own architecture, the runner-host realizer's read of a
    real Docker engine, the container conformance cases of
    `@hobo/packs-postgres-oci`, the `storage.litestream` pattern of
    `@hobo/patterns` with a file replica and a NATS replica, and the Service
    and Deployment resolvers of `@hobo/cloud-kubernetes` against a one-node
    k3s cluster that runs the Deployment's Pods.
  - `validation-probe`, `validate-direct`, `direct-probe` and `validate-retry`
    form the recovery chain described under **Gate**.
  - `required-checks` is `PR impact gate`, the only check the `main`
    ruleset requires. It runs on every ready pull request and every merge
    group, and passes or fails from the validation jobs' results. For split
    same-repository PRs whose workers did not record their own evidence, it
    first checks every `validation-part-*` result against the plan and
    records the tested tree. No job posts check runs through the API.
  - `lint-cache-seed` ("Main build cache") runs on pushes to `main` only.

  The four validation jobs share one step list, so a step change reaches all
  of them.

  On a merge group, every validation job except `validate-parts` first runs
  `scripts/ci/merge-group-head.mts` (step `group-head`), right after checkout
  and before preflight, the verified-tree lookup and the install. It reads
  the pull request number from the `gh-readonly-queue/main/pr-<n>-<sha>` ref,
  reads that pull request's current `head.sha` from REST
  `repos/{owner}/{repo}/pulls/<n>` with the job's `GITHUB_TOKEN`
  (`pull-requests: read`, which the validation jobs already hold), and
  fails unless the group's tree equals
  `git merge-tree --write-tree <group base> <current head>`. The failure names
  the current head and the stale PR-side commit: the second parent of a
  merge-commit group, or, for a squash-style group with only the base as
  parent, every commit among the last 20 first-parent ancestors of the
  current head that merges to the group's tree. Merge commits from `main`
  often merge to the same tree, so a squash-style failure can name several.
  This catches a group GitHub built from a head older than the pull request's
  latest push, as merge group `a18022b718` was for #5792 (built from
  `5740a32158` one second after `f5dd19bfe2` was pushed), on every enqueue
  path: the UI, auto-merge and `stack:land`. Each queue entry has its own
  merge group whose base already contains the entries ahead of it, so the
  ref names one pull request and the check compares that one; the entries
  ahead are checked by their own groups. It is a workflow step rather than a
  lane because lanes run inside `ci:verify` after preflight and the install,
  and a split plan runs them only on a second runner. The check cannot see a
  pull request record that still lags when the job reads it.

  One other tree passes. When a stack layer is queued on top of its parent
  layer, GitHub applies only the layer's own diff, using the parent layer's
  head as the merge base. A plain merge of the same head conflicts if both
  layers change the same lines and a layer below was squashed (#7294 failed
  this way twice on 2026-12-24). The check accepts that tree only if the pull
  request targets a branch other than `main`, the `base.sha` GitHub gives for
  it is an ancestor of the head, merging that commit into the group base
  changes nothing, and the tree is exactly
  `git merge-tree --merge-base=<base.sha> <group base> <current head>`. Such a
  group always validates as a refreshed pull request, without checkpoint reuse.
  Any other group whose head conflicts with the base is refused with the advice
  to merge `main` into the branch, because queueing it again gives the same tree.

  Before any of that, the step requires a successful `PR impact gate` on the
  pull request's exact current head. It takes the newest HoBo CI Fabric
  `pull_request` run for that commit and reads the gate job from it with
  `actions: read`. A gate that is missing, pending, failed, skipped or cancelled
  fails the group, and the error says what to do. A missing or pending gate is
  read three times, three seconds apart, before it fails. A refusal
  that waiting cannot change, such as a token without access, gets the same
  three reads. After a rate limit, a server error or an incomplete listing the
  step keeps reading for up to seven minutes, shared with the pull request
  read. It backs off between reads, and waits as long as `Retry-After` or the
  rate-limit reset asks. If that is longer than the time left, it fails at
  once. The log and the error name the HTTP status or the count that did not
  match, and the rate limit left. The step never passes without reading a
  successful gate.
  On 2026-12-24 GitHub answered 403 to every Actions listing for six minutes,
  and the three quick reads used then failed 14 merge groups in a row.
  Without the gate check, #7069 was queued one second
  after a push, GitHub never started its run, and the entry held a group slot
  for 54 minutes.

  After verifying the tree, the same step checks the [base drift rules](stack-landing.md#when-a-stack-has-fallen-behind)
  before any reuse decision. The first parent must equal the event base. A
  second parent must match the current PR head. Squash groups have only one
  parent, so the comparison always uses the PR head already verified above.
  The event base must contain the checkout’s `origin/main` and the base named
  by the queue ref. This includes earlier speculative entries in the base
  changes. The PR side excludes inherited files identical in the head and
  base, then includes every actual change from the event base to the group.
  A verified group with the same tree as its base has no changes to compare.
  For changed groups, ambiguous history
  or unexpected parents fail the step, and an overlap selects the lanes a
  refreshed pull request would run, except those whose verdict is `outside`.
  The drift check reads local Git objects
  and grants no credit toward other checks.
- **Fabric** routes the `Validate planned checks` job through RelayRunner.
  The job checks out full history, plans lanes from the tested tree, and runs focused plans
  in that checkout. Only the planner looks up queue evidence. When the work left
  after verification is still broad, it distributes the original plan. Each
  worker installs for its full assignment, then independently verifies partial
  evidence against its own runtime and the whole plan before taking credit.
  A worker without matching evidence executes its full assignment. A focused
  remainder stays local. When the two pricing shards run independently of
  one PR gate worker, each worker checks its revision and its exact results.
  The gate worker records only its own checkpoint. The required gate waits
  for all matrix entries. A failed or cancelled collector still fails the gate.
  The queue accepts artifacts only from successful runs. Shared assignments, additional groups and unknown lanes keep the
  collector. On those same-repository PRs the evidence relay runs alongside
  the workers. The read-only collector waits for every group to
  succeed before downloading and checking receipts. Its sparse checkout includes
  the mise lock sidecars and the CI provider source used to size job memory.
  For pricing plans without workspace tests and plans with six workspace
  shards, compare the local and distributed estimates. The estimate runs two
  workspace shards at a time at 115 seconds each. On 2026-12-17 one runner
  took 102 seconds for two shards and 356–529 seconds for five to seven.
  That price holds only for a scoped plan. A change that selects every
  package also runs as eight shards, and each then takes about 390 seconds,
  so `workspace-tests.scope.sh` prints `whole-workspace=true` and the forecast
  prices such a plan from its own recorded times. Two shards alone on a runner
  are uneven, so a pair is priced at its slowest recorded time: 271 seconds in
  a scoped plan and 436 in a whole-workspace plan. The kill-sequence suite that
  joined `release-integration` on 2026-12-24 raised that lane from 17–34
  seconds to 83–133, so it is priced at 133. Each merge-group validation
  job prints its forecast and its actual time as a `lane time forecast`
  notice, and CI health raises Q2 when they drift apart.
  Budget 75 seconds for local setup and reporting and 156 seconds for
  distributed execution. For independent workers the forecast deducts 34
  seconds for the avoided join based on runs 49323167688 and 49329518428.
  Require at least 20 seconds of projected savings. Plans without workspace
  tests claim no shared workspace coverage.
  Before it splits any plan, the planner reads its own queue wait from the
  run's jobs API. It adds 120 seconds plus four times that wait, up to 900
  seconds, to the distributed estimate. It runs the plan itself unless the
  split still saves 20 seconds. Across 36 split runs on 2026-12-17 the slowest
  group waited 2–863 seconds, and this forecast missed by a median of 126
  seconds. If the planner cannot read its wait, it keeps the split.
  Both reads use the step's per-job `GITHUB_TOKEN` and nothing else.
  A pull-request planner first counts queued and running merge-group runs
  (`actions/runs?event=merge_group`). While any exist, or the count cannot be
  read, it runs the plan itself and leaves `validate-parts` empty, so a pull
  request holds one runner and merge groups do not queue behind its groups.
  A merge group chooses its plan against the merge queue's 45-minute check
  timeout first and by speed second. The planner adds the time since the
  run's first job was created to each plan's slowest recorded lane times. One
  runner also carries the Docker lanes that start after it and another wait as
  long as the planner's own. A split carries the longest recorded group wait,
  1,025 seconds. Five of the 45 minutes stay in reserve for the gate job. If
  one plan fits, it runs; if both fit, the speed forecast above decides; if
  neither fits, the faster one runs and the planner prints a
  `merge group may miss the queue deadline` warning. The `Merge queue
  deadline` log line shows both finish times. Run 51496480652 is the recorded
  miss: a whole-workspace plan forecast at 855 seconds on one runner took
  2,137, left four minutes for its Docker lanes and was removed at 45 minutes. Over the 24 hours to 2026-12-17 19:45Z
  every Fabric validation job ran on `ubuntu-latest`, capped at 20
  concurrent jobs; pull requests held 107 of 152 runner-hours, 90 of them in
  `validate-parts`. Merge-group jobs waited a median 2 seconds while fewer
  than five pull-request jobs ran and 197 seconds (maximum 1,129) once 15 or
  more did.
  For four, six or eight workspace shards distributed across RelayRunner
  workers, each worker builds and tests a pair. CLI subsets use the same
  per-file weights for shard count and balancing. For expensive CLI suites
  on paired runners, the planner compares four, six and eight slices using
  four test slots per runner, eight seconds per extra process and a minimum
  improvement of ten seconds. The estimate includes competing commands.
  A single local batch retains the original cap. Other lanes run in
  independent groups. With both pricing shards selected, the emulators share
  the affected-package worker on four- and six-shard plans that have one. Two such
  runs spent 222 seconds on pricing and emulators together and 17–23 seconds
  on affected checks. On eight-shard plans with both pricing shards, AWS
  uses the affected-package worker and Cloudflare stays with pricing.
  If no affected-package worker exists, AWS gets its own group, joined
  by Cloudflare on four- and six-shard plans. Each group uses an isolated checkout.
  In four eight-shard
  runs the emulator and pricing checks together took 102–120 seconds, while
  live databases, validation and the remaining checks took 159–213 seconds.
  With both heavy checks present, the pricing worker takes the production
  build and single release integration shard (21–25 seconds combined).
  On six- and eight-shard plans without pricing lanes, the affected-package
  worker and the live-database worker are packed by measured lane time
  (`measuredLaneSeconds` in `scripts/ci/validation-pool.mts`): live databases
  run alone, and validation, builds, release integration and the lock and
  secret checks join the affected checks. In 39 six-shard runs the shared
  live-database worker was the slowest group every time (median 291 seconds
  against 186 for the slowest workspace pair). A residual lane with no
  measured time leaves both groups as planned.
  Plans with affected checks keep the same worker count. Rivet retains its own worker. When both pricing lanes accompany a smaller workspace
  batch, the batch stays together and each pricing lane runs independently.
  A single workspace shard with AWS and no pricing pair can run alongside
  emulators and other checks when the estimated saving after dispatch is at
  least 20 seconds. With live data, the workspace also handles the affected
  checks, production build and one release integration shard.
  Otherwise a single workspace shard shares the checks runner unless live databases
  are needed. Keep workspace work first so dependent checks can reuse its results.
  A change to the release-only dependency recovery action alone does not
  select live databases. Shared dependency setup and data changes still do.
  Root type checking follows test imports into the CLI and CI applications.
  Its Turbo dependencies build the public core and SDK declarations so a
  fresh checkout checks the same imports as a previously built checkout.
  An isolated change to that task's build dependencies does not select
  AWS or Cloudflare emulators on a PR. Other Turbo edits and any matching
  provider inputs still select those lanes.
  A trusted PR with shared assignments joins results from all groups and
  requires proof for every suite assigned elsewhere. Its required gate checks
  both worker success and the combined evidence. A runtime mismatch disables checkpoint reuse.
  Workspace suites count from any group, mixed or workspace-only, when that
  group's workspace-tests lanes passed; a failed or missing workspace lane
  gives no credit, so a planned suite that never ran still fails verification.
  Forks and merge groups run without cross-worker test credit. The checkout keeps complete commit and tree
  history. PR and queue jobs fetch current files and materialize both sides of
  every change, including intermediate commits and deletions, before planning.
  Each worker checks its group against the reconstructed plan for both installation
  and execution. A dedicated Rivet worker includes its Turbo test build dependencies.
  Filtered installs include the training and runtime link prerequisites so the
  preparation hook can finish without a second install. A group of
  workspace test shards installs the packages for its own shards. If any of
  those shards needs the complete lockfile, the group installs everything. The
  data-live group installs its data, billing, broker, CI core, journal and tenant packages and their
  dependencies: 97 of 233 projects on 2026-12-24. A full install there took
  40–48 seconds; the 64-project pricing install took 20–26 seconds. The
  pr-affected group installs `@hobo/ci-dagger`, the affected packages and the
  packages their Turbo tasks build first, 55–62 of 226 projects on sampled PRs.
  Its `downloads` hosts include Docker Hub’s S3 blob CDN when `apps/site`
  prebuild fetches a digest-pinned BusyBox layer through the registry API.
  It adds `@hobo/schema-tools` when an affected package’s build, check or test
  script runs it, as a `test:schema` script does;
  a whole-workspace affected plan keeps the full install. The typecheck-dependents
  group installs the packages it type-checks and the packages they build first. Two workspaces that
  share a directory or a package name stop the planner with a
  `DuplicateKeyConflict` instead of the later one replacing the earlier one.
  Unrecognized install
  requirements retain the full workspace install. The registered MCP launcher
  compares the installed lockfile to the repository lockfile, so its cold-start
  test needs a complete install. Cold PR pricing runs use the push lane's
  build graph to verify generation and compile once. Up to two Turbo test
  tasks share the worker budget when all predecessors are builds. Test-only
  results are uncached. A cache hit, missing cache status or another kind of
  predecessor keeps Turbo in charge with concurrency one for both integration
  prerequisites and validation. Alchemy-only changes retain native affected
  selection. The pricing integration build prepares the
  SQLite test providers before running conformance without Turbo prerequisites.
  If an install fails and `pnpm-lock.yaml` refers to a package it has no entry
  for, the job adds a `Broken lockfile` error. Git can merge two lockfile
  changes cleanly as text and still leave such a gap, as #7396 did on
  2026-12-24. In a merge group the message compares the group's base, so it
  says whether this pull request broke the lockfile or an entry ahead of it did,
  and gives the repair command.
  When the merge-group tree equals its base, Fabric skips the diff-driven workspace,
  scripts, model and integration lanes and retains action-lock, runner, CI and plugin checks.
  Before restoring dependencies, the queue checks the successful PR's evidence against
  the queue base, tree, runtime and CI policy. A v3 checkpoint can cover the affected
  checks for an app, package or example change, including accompanying
  Markdown under docs when the plan remains affected-only. It also covers private
  `.test.ts` files in control-plane-integration, provider-conformance,
  provider-planning, rivet-composition and service-emulators. Other changes in
  `tools/` still require fresh impact validation. Older receipts cover matching
  test shards. Missing or inconsistent evidence leaves the affected checks in place.
  The plugin is always validated against the queue commit. When promotion follows
  a successful plugin build in the same job, it uses the built CLI and bundle
  for the MCP smoke test. Missing outputs keep the prerequisite build.
  When only plugin validation,
  action-lock and secret scanning remain, dependency-layer misses install the plugin
  build's workspace closure. An unchanged merge-group tree alone does not select that
  closure: other selected lanes still need their own dependencies. A runner
  with no mounted store installs from the registry. Mounted layers must match both the
  checkout and the payload marker before replacing workspace links.
  Every job that checks out a sparse file list or cone is held to the files its
  `run:` steps execute: `scripts/checks/sparse-checkout-closure.mts`, through
  `requiredClosure` in `scripts/lib/required-closure.mts`, follows each
  invoked script's relative and `#hobo/...` imports (dynamic ones too, type-only
  ones not) and the root `package.json` that declares the latter, the
  files it reads beside itself and, for an entry script, the files it reads from
  the working directory, and fails when the checkout leaves one out.
  It reads the paths a job passes to `hobo-checkout`, expands `mise run` tasks,
  pnpm scripts, shell files and local actions in step order, and tracks what
  those steps have installed and built. A script then fails the check when an
  import it evaluates at load names a package no earlier step installed, a
  `dist/` file no earlier step built, also through a root `#hobo/...` import, or
  a package no manifest declares. Each lane script is held to the same rule,
  starting from nothing built and from the install its `needs` declares. Lazy
  imports, step conditions and commands other than `node` scripts are not judged.
  The `pr-gate-validation` lane runs it on every pull request and merge group,
  whatever changed; `scripts/test/sparse-checkout-closure.test.ts` holds its
  negative controls, including the imports that stopped the nightly releases of
  2026-12-18 to 12-20.
  `scripts/checks/post-merge-artifacts.mts` runs in the same lane. It finds
  every workflow job that can publish (write access to packages, pages,
  contents, id-token or attestations) and every job before it that uploads an
  artifact. Each must be named in the `from` of a lane that runs on pull
  requests, or have a reason in that file. A reason that excuses nothing is
  refused too. It trusts `from`: that the lane builds the artifact, and starts
  for its inputs, is for the reviewer to check.
  Provider checks fall back to the pricing suite's Turbo archive on a Fabric miss.
  Install logs report actual pnpm reuse and downloads separately from layer matches.
  All verification installs bound fetch concurrency. Plugin-only installs use symlinked executables.
  It runs workspace preparation and resolves native binaries from the lockfile's platform
  packages. Dependency lifecycle hooks continue to run on full installs.
  Effect diagnostics use their own tool workspace, so their native compiler is installed
  by the full development install and stays outside the plugin build closure.
  Protobuf generation resolves Buf from the schema tooling workspace.
  Without a local Turbo archive or a configured remote tier, the plugin lane compiles that
  closure in one pass with the workspace compiler driver before validating the relay's
  generated sources, bundling and validating the plugin. The Vercel deployment CLI
  is installed separately by the full workspace install.
  The architecture guard rejects new static `*.pact.json` files in the Git index
  during pre-commit and in the branch diff during promotion. Unstaged files
  stay outside the staged check. Keep executable Pact tests in the owning package.
  The architecture guard classifies private manifests under `tools/` that declare
  only development dependencies as tooling when the workspace contains no code.
  The pinned version toolchain is prepared alongside that build and must pass before
  bundle validation. Runner and Fabric contract verification runs on demand.
  Fabric restores its job or partition archive without probing for a whole-workspace
  build archive. A preferred archive match, including a prefix match from an earlier
  commit, avoids a second fallback download. Pricing saves a suite archive only
  after a successful run with new cache files identified by Turbo run summaries.
  An unreadable base keeps the full fallback. The manual scripts-test lane checks
  the current Fabric workflow alongside the standalone workflows.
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
  budget is split rather than trimmed: `state-machine-verification` runs six shards of the sorted
  skills and proof scripts, `pricing-gate` has a pricing integration shard and an Alchemy Rivet provider shard
  (the integration shard builds `@hobo/economics-broker` and its dependencies before the root
  Alchemy integration test, even when an affected-only run builds nothing else),
  and `pricing-models` two halves of its model list. Each pricing-model shard runs
  its assigned checkers concurrently, divides its worker budget by the number of
  shards, uses the pinned model checker, and gives each checker its own scratch
  directory. The worker pool passes checker paths as arguments and suppresses
  empty batches. A failing checker fails the shard after the pool finishes.
- **Run** (`ci-lanes.mts run --lanes=a,b:0`): the validating job (`validate`, a
  `validate-parts` worker or a recovery job) checks out, runs preflight (tools are
  the union the lanes ask for), restores the Turbo cache and installs once. Hosted bootstrap
  installs scoped tools such as Z3 only when requested. It then runs its lanes:
  non-Turbo lanes concurrently, starting with the longest estimates, and `turbo: true` lanes one at
  a time in plan order. Fabric builds release integration dependencies once and lets Vitest schedule
  both integration projects within the runner's worker budget. Each lane gets private `LANE_TMP`
  and `LANE_ARTIFACTS`; `pricing-models` uses `@hobo/model-check` with a separate temporary
  directory for each checker. Exit 78 means "not needed for this diff". The runner sets its
  exit status and lets Node flush standard output, so a long failing lane's whole log reaches the
  job log instead of being cut off at the pipe buffer; `scripts/test/ci-lanes-output.test.ts`
  pipes a 20,000-line failing lane through the runner and checks its last line and error annotation.
  The AWS emulator runner sends both KMS and Batch scenarios to its Moto instance; official-only
  mode skips those Moto-backed scenarios.
  A lane script killed by a timeout can leave its workers running, so
  `scripts/test/pricing-workflow-model-trigger.test.ts` gives every simulated run its
  own call log.
- **Gate** (the required `PR impact gate`) passes when validation passed. RelayRunner chooses Linux capacity on the first attempt.
  A GitHub-hosted probe inspects failures in routing, planning, validation groups
  and evidence collection. A rejected runner setup, empty job or disconnected
  worker can trigger a complete replay. A failed check prevents that replay.
  A validation job that failed a check says so in its `checks-failed` output,
  which skips the probe, so the gate reports the failure without a second wait
  for a runner. In a merge group the first failed validation group also stops
  the others (`fail-fast`); a pull request still runs every group. The probe
  ignores groups stopped this way when it decides whether a lost runner can be
  retried. The `VerdictPath` model in `verify-ci-impact-gate` and
  `scripts/test/verdict-path.test.ts` hold this.
  Fabric reads the provider list and routing code from trusted main. It can try
  one other eligible provider directly, excluding the failed provider across
  machine sizes. Fork PRs skip this direct attempt. A merge group's direct
  attempt has a reliability tier: it takes only a provider whose health,
  measured from the live job queue, reaches `runnerRouting.mergeGroup.minPoolHealth`
  in `.hobo/ci.json` (committed `healthy`, so a quiet, degraded or merely
  ledger-vouched provider is skipped). Pull requests keep every provider. If
  capacity is unknown, no provider qualifies or the direct worker fails to
  start, GitHub runs the same validation steps on Ubuntu. The direct attempt
  leaves the Docker lanes out, since the provider it picks may be a box
  without Docker; when they did not pass in `validate-docker`, GitHub runs the
  whole plan on Ubuntu after the direct attempt. Full workflow reruns use GitHub directly.
  Use "Re-run all jobs", not "Re-run failed jobs", when only the gate was
  cancelled or failed. A partial re-run does not start `validate-retry`, and
  the gate fails even though validation had passed. The likely cause is that
  `relay-validate` runs on the first attempt only: the re-run marks it
  skipped, and `validate`, which needs it, then counts as skipped too. The
  failure happened to all five such runs read on
  2026-12-26. The gate then names the fix and prints the results it received.
  It does not accept an earlier attempt, because a skipped `validate-docker`
  can mean that the plan had no Docker lanes or that the attempt was cancelled.
  The queue reaper and CI health monitor run independently on GitHub.
  The gate job also runs on GitHub. On a pull request its `!cancelled()` guard
  releases the concurrency group when a newer push cancels the run. A merge
  group runs it with `always()`, so a cancelled group reports failure instead
  of leaving the queue waiting for checks that never come.
  A relay that needs another job starts its `if` with `!cancelled()` and
  checks that job's result. Without the guard, a skipped ancestor skips the
  relay and its job, so a split validation never runs its groups.
  `actions:lint` enforces this.

Fabric flattens the planned buckets for PRs and merge groups and executes the
selected lanes in the validation checkout. The standalone actions lock, pricing and release workflows keep
their push, tag, schedule or dispatch triggers as applicable.

Changes to the CLI CD, fleet, JSON and remote broker test fixtures select
their importing tests through the dependency walker. Deleted fixtures and
unclassified helpers still select the owning package. Changes to CLI source
retain full package coverage.

CLI, CD core, commands, codegen and Alchemy Rivet use Vitest file shards when
their estimated runtime warrants it. Each shard receives a distinct `--shard`
index. Each index receives the same selected file list. CLI, commands and
Alchemy Rivet balance files using checked-in durations. Codegen uses Vitest's
default partition. With the current estimates commands and codegen each
receive two shards. The application build suite runs once. All five tasks
share the existing worker pool. At four workers the fifth task waits for a
slot, which must be counted in the critical path.

Run `node scripts/test/workspace-test-isolation.test.ts` to verify that CLI
tests which rebuild the workspace run in the first shard. The check uses
`pnpm` to list the files in each shard. If it reports `spawnSync pnpm EPERM`,
rerun it where the process can launch pnpm and capture its output. An empty
file list from a failed subprocess tells you nothing about shard assignment.

The native Turbo shard tests build a temporary workspace with its own package
names. They select Turbo inside that workspace even when the parent runner
uses the cold batch build for HoBo.

Workspace source checks use the pinned TSRS compiler. Additional contract and
framework checks retain their own commands. For a changed Vitest file under
`test/`, the planner can select that file and its readers when the compiler
only includes `src`, the package does not expose its tests, and the test
command has no custom lifecycle or positional filters. Deleted files,
unreadable inputs, custom commands and changes to shared build configuration
retain broader coverage. The planner keeps separate search results for
dependency checks and checks for direct readers outside the package graph.

Verification uses the install requirements declared by each selected project
check alongside the test graph. Site type checking includes the schema tools.
CLI build and plugin bundle checks include the CLI dependencies. An unknown
command or missing workspace falls back to a full frozen install.

The scheduler uses per-file weights for subsets in
`scripts/ci/commands-shard-seconds.json` and `scripts/ci/codegen-shard-seconds.json`.
These sum passing case times by file from local, single-worker runs with the
Vitest cache disabled. Unmeasured files and files under half a second use a
0.2 second estimate. Package tests with custom commands remain unsplit.
After a successful shared workspace build, available workers take the longest
estimated test commands first across the planned shards. Each command has its
own scratch directory and retains its shard's identity in the logs.
The native shard tests use a fresh Turbo cache per fixture so an earlier run
cannot supply the build that the test counts.
One logical shard can contain independent commands from several packages.
It uses the same bounded worker pool. Shard counts alone do not measure speed.
The batch reads one Turbo graph for the union of selected packages. Each shard
keeps its own file filters. An incomplete graph or a dependency on another test
task sends the batch back to the ordinary planner.

The workspace planner and test workers invoke the installed Turbo binary
directly when available. Install-free planning retains the mise invocation.
The worker records the executable and arguments for each test in
`workspace-timings.jsonl`. In a shared batch, only tests that reach the WASM
or local runtime or the CLI through the build graph need Wasmtime prewarming.
Tests without a known build keep the normal setup. A configured Wasmtime
binary takes precedence.

The distributed validation matrix and main pricing suites request at least
four CPUs through RelayRunner. This request does not determine the memory
limit. Preflight still caps Vitest and Turbo using the actual runner capacity.
Short routes, planning, evidence and reporting keep the default runner size.

The standalone pricing gate installs each matrix suite with its Turbo test
prerequisites, integration builds, Wasmtime setup and workspace preparation tools.
The pricing boundary check also reads YAML through the GitHub Actions workspace.
An unknown filter or unreadable graph selects a full frozen install.

On PRs, pricing shard 1 runs the complete Alchemy Rivet provider suite.
The pricing lane uses up to four Vitest partitions within the preflight worker
budget. The duration weights come from the local 86-file suite. Recheck the
largest partition after adding live fixtures. An unmeasured file defaults to 0.2s.
A passing result from that shard in the same validation job lets the workspace batch
reuse provider tests. The separate `tools/rivet-composition` workspace owns the live
matrix and the generated WebAssembly probe. The impact planner selects these and
the runtime Rivet package independently. Other consumers keep their prerequisite
builds. Merge groups never use the PR-only signal. Main-branch pricing includes
both the provider and composition suites. Before fetching dependencies, each
matrix member checks the full push diff. A change confined to unrelated CLI
sources or descriptive package metadata can skip these suites only if the
workspace graph proves disconnection from every pricing root, including
composition. Manual dispatch, uncertain diffs and dependency changes run them.

Promotion keeps root typechecking for orchestration-only edits. Changes to the
CI planner, workflow dispatcher, validation pool, lane checkpoints and manual
verification tests alone do not require the root product test suite. The
`reached-scripts-tests` lane covers these edits and mixed product edits retain product tests.
Run `scripts-tests` in the manual verification workflow to check the dependency
image publisher, its permissions, and its relay and cache policies.
Changes to the publisher still select the provider tests that read its deployment
files. Editing the image build script also selects the full provider suite.

The private workspaces `tools/control-plane-integration`, `tools/iac-alchemy-integration`,
`tools/provider-planning`, `tools/provider-conformance` and `tools/service-emulators`
declare test dependencies separately. Only the service emulator needs the GitHub relay and its Alchemy build.
Single-provider client tests belong in the provider package. CLI tests own
command behavior, process boundaries and CLI integration.
The CLI topology integration tests reuse Node bytecode across subprocesses
while giving each test its own project and home directory.

The PR release contract checks each selected OCI image against its live contract
using the pinned runtime or carrier base. The SDK, CLI and MCP use a dedicated
shard so the build can reuse their prerequisite candidates. The runner-image
lane controls when the CI worker image itself needs verification.
The assembler tries the archive format that matches Docker's image store first
and verifies the loaded image identity.
SDK artifact staging owns the shared SDK build before packing and verification.

The Rivet provider
tests share the Turbo prerequisites and type checks before running in up to
three duration-balanced Vitest processes. Each process keeps one Vitest worker
and its own temporary state directory.

A lane script must not repeat checkout, preflight, Turbo cache, pnpm store or install, must not
touch git state or `$GITHUB_OUTPUT`/`$GITHUB_ENV`, and must keep its own scope check.

A pull request runs the `scripts/test` files its diff reaches. The `reached-scripts-tests` lane
selects a test when a changed file is the test, is imported by it, or is a file it names. A changed
file inside a workspace package counts only when the test's own scripts import it, name it, or match it
with a literal pattern passed to `globSync` or `readsLiveTree`, because almost every scripts test depends on some package.

A scripts test should state its rule on a small fixed tree. One that must read the real packages says
which files it reads with literal patterns, for example `readsLiveTree("**/package.json")`
(`scripts/lib/live-tree.mts`), so a pull request that changes such a file runs the test.
`pnpm run test:scripts` records the files each test and the Node programs it starts open
(`scripts/lib/record-reads.mts`). It fails when a test opened a package file whose change would not
select it, or when nothing recorded the test, so a new test cannot leave its inputs unstated. The
recorder does not see files another program such as Git reads, or a test that only checks whether a file exists or lists a directory.

The lane sits in the validation job, asks for no
job of its own, ends after eight minutes, and is skipped when no test is reached. It does not run in
merge groups. [HoBo manual verification](../../.github/workflows/verification.yml) runs every
scripts test each night (`scripts-tests`), the CI guard each night (`ci-guard`) and the deep tests each
Sunday (`deep-tests`), and [the CI health monitor](health-monitor.md#manual-only-checks) reports a red one. The
repositories those tests create ignore `HOBO_CHECK_BASE`, so a developer who sets it sees the same result.

The lane prepares Chromium when a selected test uses the Playwright browser helper.

Dispatch the `scripts-tests` suite in [HoBo manual verification](../../.github/workflows/verification.yml)
to run repository script tests, developer-environment tests, and skill mirror
checks. The suite builds the workspace dependencies those tests import and
shares Node's compiled bytecode across subprocesses. `scripts/ci/scripts-test-selection.mts`
still selects the script tests a local change reaches: a changed test, every test
that imports a changed file directly or transitively, and every test that names a
changed file. Shared test infrastructure, `scripts/test/`, and an untraced
`.github/` path select the whole suite. The static release contract tests
(`RELEASE_CONTRACT_TESTS`) stay with that selection.

The `scripts-tests` suite also type-checks the skill scripts and runs the OptimizeXP harness and feature tests and the fleet deployment asset tests.

The scripts-test selection builds its file graph once for each repository snapshot, so asking it about
several changes reads and parses each file once.

Integration checks changed shell syntax and the scoped npm manifest. The
release train builds and inspects the actual OCI layouts before handoff and
verifies the installable CLI candidate. Docker runs when the release train
builds the layouts it will publish. Each candidate must pass inspection before
handoff. The site validates the assembled distribution before publishing it.
The `pages-dist` lane builds the site and runs the Pages release's two
rendered checks in Chromium when a pull request changes `apps/site/` or
`examples/`, or the lane itself; before it, those checks first ran after merge. It takes about two
minutes from a cold build. Its `downloads`
are the hosts the site build fetches digest-pinned assets from, as in
`pr-affected`.
Pull requests check the release images their changes reach, from the input
keys `release-oci-affected.mts` computes. `release-oci-live` builds the images
whose Dockerfile, manifest entry or build scripts changed, and the images built
from them, without publishing any. `release-staging` covers a changed package
or lockfile: it stages the files each image ships and, for the SDK, packs the
npm archives, installs them as a customer does and runs the acceptance
programs. Its build includes the site, so its
`downloads` are the hosts of the site's digest-pinned assets. Both lanes use
`pr-check` as the release version, because a pull request's ref names none.
A change to `release-staging` itself stages every image, about four minutes
on four cores. `release-oci-live` splits the images over two shards,
and a shard keeps its number when only one is planned. Neither lane runs in an
ordinary merge group. `runner-controller-release` builds the controller that
`release-runner-controller-build` hands to the signing job and starts it with
`--self-check`, without signing or publishing it, when a change reaches the build script, the package, a workspace
dependency or the daemon's bundled `scripts/lib/deps-key.mts` helper. The manual `ci-guard` suite
inspects the workflow definitions. The 12 GiB disk guard applies
on self-hosted workers.

The changed-file Oxlint check batches up to 2,000 misses per process. For the
34 changed sources in that run it starts one single-threaded Oxlint process
and loads the JS plugins once. The full-repository lint keeps its parallel
shards and both entry points enforce the same anti-slop rules.

## Pricing and provider integration

AWS Yard declares the contract harness as a development dependency so component subprocesses can resolve the TypeScript source loader in an isolated pnpm install.

The AWS and Cloudflare lanes finish their builds before starting tests. They
use the workspace build limit (one task per available CPU, reserving 768 MiB
and budgeting 1 GiB per task) or an explicit `HOBO_TURBO_BUILD_CONCURRENCY`.
The test worker limit still applies when Vitest starts. Merge-group smoke
and CLI release builds use that same build budget. The offline realize proof
and candidate integration tests use the workspace compiler with generated-code
verification when the planner requests a cold batch build. The CLI release uses
Turbo's build graph for both compilation and packaging. If the runner's
dependency layer misses, this job installs the root tools and the CLI dependency
closure from the frozen lockfile. Other release jobs keep the full fallback.
On a cold build it runs external packages with their declared compilers and
batches the workspace projects through TSRS with generated-code verification.
When internal build results are available Turbo restores them and rebuilds misses.

On a cold PR or merge-group worker, root tests and type checking read their own
Turbo task graphs. When all internal builds miss, Turbo runs or restores
external leaf builds with their native compilers and TSRS rechecks internal
projects with the plugin build's incremental TSRS state. The root check itself
always runs uncached on this path. An internal hit or unsupported graph keeps
the full Turbo command. When both are selected, the type check runs first
so the two builds cannot overwrite each other’s TSRS solution file.
The cold Dagger and artifact verification prerequisites
use the same incremental builder so they do not depend on the root check
populating Turbo's archive cache. Warm workers keep their existing cache path.

The AWS emulator lane verifies the pinned package digest on the runner and again
inside a network-isolated staging container. It extracts into a run-owned Docker
volume that the emulator mounts read-only. Shared-filesystem callers may instead
mount the verified executable read-only. After those tests the lane unpacks the
same verified package and runs the `@hobo/cloud-aws` resolvers against it, then
the OpenSesame STS session test in `@hobo/service-emulators`. Packages are
built before either run, outside its 120-second limit.
Emulator test files run in up to four
workers with a separate Alchemy profile per file. The runner's memory cap can lower the worker count.
After verifying the archive, the runner starts Moto while staging the official
emulator. It waits for both before testing and drains startup before cleanup.
The emulator-only Vitest configuration schedules the real minute-bound
delivery and mapped-resource suites first. The default order applies to
other files. Up to two independent cases can overlap under the worker cap. Cases
that reuse storage or queue state still run in sequence.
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

The CLI release bundle records the Git revision and sorted build outputs.
Archive timestamps use the Unix epoch so rebuilding the same files with the
same permissions on another runner preserves the bundle digest.

| Environment or decision | Automatic work | Separate cadence or manual work |
| --- | --- | --- |
| Integration on a ready PR or merge group | Fabric plans affected workspace, CLI behavior, dependency, consumer, action pin, trust and secret checks. The aggregate reporter preserves the required contexts. A failed validation can trigger the recovery probe. | Developer bootstraps, CI parity, formal models, mutation sweeps and forced cold Pages builds run on request. |
| Integrated main | Fabric checks the push, Actions lock verifies changed action pins, pricing and fleet integration check their affected paths. The dependency-image publisher maintains a CI input. | Pricing and provider emulator jobs ignore edits confined to proof models, checker drivers or the scorecard. Product source, CUE contracts and mixed diffs retain product validation. The live data tests follow the database test inputs, their dependency graph, and shared runner tools. |
| Release candidate and stable | The HoBo train qualifies the daily revision or authorized release, inspects image layouts, publishes digests, attests and promotes. Pages checks WIT inputs and the site at rollout. Pricing packs, installs and verifies its tagged tarball. The ts-autocode release checks its npm contents. | Integrating a pinned ts-autocode dependency checks the consumer surface. Pricing packaging, live OCI and the full CLI pnpm-deploy rehearsal are available on demand. The release CLI bundles its SDK overlay. Integration exercises the tarball overlay and verifies a consumer import. |
| Operations and evidence | CI health and fleet probes, queue recovery, PR supersession, the provider ledger, scheduled examples, nightly fuzzing and the nightly S0 stage gate follow their own triggers. | App credentials, hosting and Vercel evidence, fleet scorecards and runner acceptance have manual entries. Reusable lane and relay workflows run on their caller's event. |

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
A manifest edit that changes only the description or `test`, `typecheck`,
`lint` and `verify` scripts tests its own package and direct readers of that
file, unless a build script runs the edited script.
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
builds, types, consumer contracts, pinned action integrity, action policy, and secret scanning.
The signed-artifact contract also runs for affected pull requests and merge
groups; the OCI release workflow creates provenance and SBOM attestations.
`test/actions-policy.test.ts` checks that pull-request and merge-group validation
assert the CI fabric contract against the checked-out workflows and lanes.
The manual suite also runs the guard package tests and arbitre.
Verified evidence can satisfy a repeated check when its inputs still match.
The cold developer loop, CI and release harness tests, runner-image
verification, simulations, formal models, and mutation sweeps run on demand.
The `ci-deps-image` lane builds the dependency layer, without pushing it, on a
pull request that changes its recipe or the pnpm settings, `.npmrc`,
`.pnpmfile.cjs` or patches it installs with. A changed lockfile alone does not
start it, because the pull request already installs from that lockfile. The `main` ruleset requires only `PR impact gate`.
Use [HoBo manual verification](../../.github/workflows/verification.yml)
on `main` to dispatch an individual suite. The workflow reads the lane's tool
and dependency requirements before setup. A suite whose lane needs Docker runs
in `verify-docker` on a GitHub-hosted relay; the others run in `verify`. The CI fabric contract and its private workspace tests run on demand. Site, CLI, and Relay typechecks are
also available there, or locally as `mise run site:typecheck`,
`mise run cli:typecheck`, and `mise run relay:typecheck`. The project task
files under `.mise/tasks/` delegate to Turbo and the package scripts. Mise
discovers these files automatically. Adding an orchestration task leaves the
root toolchain inputs intact, so workspace test selection stays impact-scoped. The site uses Astro. The CLI uses TSRS for its build and source type check,
then TypeScript for declaration checks. Relay generates its assets before its
TSRS build and Vitest tests and uses TypeScript for its separate check config.

Fabric invokes `mise run ci:verify` for the PR and merge-group events. The same
planner selects impact-scoped tests and the same executor batches workspace
shards around one prerequisite build. Before packages compile, the boundary
scan loads the kernel JSON helpers from source so clean and previously built
workspaces check the same source. The production package gate reuses the
affected Turbo build graph on package-scoped PRs. Changes to sibling pins or
workspace-wide inputs still run the full production build. Merge groups with
workspace-wide inputs qualify product checks through `mise run ci:check-wide`. The PR impact gate
owns the ts-autocode consumer checks whenever pins or consumer inputs change.

### Checks that read the whole repository

A change to one file can break any check that reads every file, so each command
in the root `check:integration` script runs on every pull request that changes a
file it reads. `WHOLE_REPO_CHECKS` in `scripts/dev/whole-repo-checks.mts`
declares those files. Most checks are cheap and declare every file. The
generated-code check, the two package schema suites and the delivery feature
files declare narrower inputs and run only when one of them changes.
`agent:check` adds the selected checks to its plan, except with `--staged`, so
commits keep their shorter selection. A merge group whose pull request result is
reused runs `agent:check -- --whole-repo` on the merged tree: the checks that
declare every file, because two pull requests that pass alone can fail together.

`standards:check` refuses a `check:integration` command that has no
declaration or that `ci:check-wide` does not run, and the planner stops on one.
`test/relevant-check-policy.test.ts` plans a change to one tracked file under each
top-level path and expects every check that declares every file.
`tools:doctor` checks the format of every CUE file, because a new cue version can
format files that a change did not touch.

Run skill typechecking and the full scripts harness during local development
or manual verification. Neither is a product promotion prerequisite. A clean
local skills check needs the public core declarations built first.

Every ready pull request runs its own CI against its own base, including
each layer of a stack. `lint:pr-scope` checks each layer's diff against its
parent, since each layer of a stack changes one workspace package and the stack
as a whole spans several (`scripts/test/pr-scope.test.ts`). Every job after
another in `hobo-ci.yml` names its status condition (`!cancelled()` or another
status function): GitHub skips a job whose implicit `success()` sees a skipped
ancestor, which once skipped every split validation group and failed the gate.
The merge-group lookup below reuses only runs of pull requests based on `main`,
so a lower layer's evidence, tested against its parent layer, is never reused.

When the base changed a package the pull request also changes, or either side
changed a workspace-wide input, the group skips this lookup and runs every pull request lane on the merged tree
([overlaps](stack-landing.md#overlaps-the-merge-group-validates)).

For a matching queue tree, the trusted lookup checks the successful PR run, both
parents of its tested commit and the exact queue base. A complete checkpoint
binds that commit, tree and base to the runtime. Linux self-hosted runners
fingerprint the OS release and installed Debian packages. Missing or different
evidence, changed CI policy or a wider workspace plan keeps fresh validation.
The hosted installer and the RelayRunner dependency-layer fallback verify the
same evidence before selecting dependencies. The execution step verifies it
again against the original plan. The installer still includes dependencies for
every outstanding lane. Secret scanning, action pin verification and impact
validation still run.
A single main advance confined to an existing AWS, Cloudflare or GitOps
provider README or Vitest config can preserve the affected-check result for
the same file types in a different provider. Both diffs must be regular
file modifications. In a temporary Git index, undoing the advance must
reconstruct the exact tested tree. Its Git commands set
`GIT_NO_LAZY_FETCH=1` instead of passing `--no-lazy-fetch`, so a Git older
than 2.44, which rejects the option, still runs them. The receipt must match the original
base, tested commit, runtime and policy. The queue still validates the
plugin and reruns every planned workspace and integration lane.
Content-only edits to the provider setup and cache actions or the provider
push probe can retain shared test receipts when the trusted workflow and
action callers are confined to the provider path. They do not qualify for
the promotion checkpoint. The non-executable CI README also preserves the
match, as does `scripts/ci/lanes/pricing-models.sh` when
the trusted lane definition lists only manual dispatch. The comparison rejects
renames, additions, deletions, file mode changes and edits to the lane definition.
This check only establishes eligibility. It cannot replace a matching PR receipt.

Commands, app-build and codegen own their private test files. Editing a test selects
that file and tests that directly read it. Production inputs, missing files
and changes to unknown helpers retain broader coverage. The six shared cloud
and resolver helpers in the conformance test directory select their readers
when the workspace builds only source and keeps tests private. For changes confined
to these helpers, the boundary checker's package inventory, comparisons and
canonical edges identify workspaces even when an edge spans several lines.
Other uses of the same directory string
still select the reader. Dependent
workspaces still check computed imports, directory reads, configuration
and transitive references. An edit to a CLI
adapter does not require the independent codegen suite.

For changes that reach commands or codegen only through development dependencies,
the planner follows imports and retains computed imports and registered runtime
fixtures for the owning package. When the registry changes, both versions
contribute tests. Missing evidence or production dependency changes retain the
full affected suite. A subset uses at most one shard per selected file.

Workspace selection follows direct readers of provider test files and the shared
Rivet messaging fixtures. For changes confined to those inputs, the workspace
suite owns those tests and each cloud provider retains its own emulator checks.
Missing inputs, production changes or no workspace coverage keep the normal lanes.

Three manual lanes of [`verification.yml`](../../.github/workflows/verification.yml) run suites that no pull request runs,
so signal V1 reports them when they are red or have not passed lately.

- `cd-mutation` runs every Stryker configuration: three shards of `pnpm run test:mutation:cd`, then `pnpm run test:mutation` for `@hobo/core` and the documentation link check. Its last shard runs the oracle check on a fixed sample of mutants in the four smaller packages that have one; `pnpm test:oracles` covers `@hobo/ci-core` too and every mutant, which takes hours.
- `deep-tests` runs `test:deep` in every package that has it, in six shards of the sorted package list.
- `state-machine-verification` runs the `verify-*` checks. When every one is selected, as in a dispatch, each shard then builds the workspace and runs its part of [`scripts/checks/proof-scripts.mts`](../../scripts/checks/proof-scripts.mts), and the first shard runs `pnpm run test:domain-verification`.

`proof-scripts.mts` finds the proof scripts that no other job runs: every mutation suite in `.agents/skills/verify-*/mutations`
and every `model/*.mts` or `proof/*.mts` script of a package that no other script imports, that starts work of its own, and
that the `pricing-models` list does not name. A new script is picked up without a list to edit. The few scripts that
are not proofs are named in `NOT_PROOFS` with the reason. `node scripts/checks/proof-scripts.mts --list` prints the scripts, and
one or more of their paths as arguments runs just those, after `pnpm run build`.

[`stage-gate-s0.yml`](../../.github/workflows/stage-gate-s0.yml) runs the whole S0 gate of
[`@hobo/stage-gate`](../../tools/stage-gate/README.md) every day at 05:23 UTC and on dispatch, from a clean checkout with
no Turbo cache. It uploads the `StageGateRecord` whether the gate passes or fails and keeps it for 90 days. A package
that does not build fails the run and still leaves a record, unless the gate itself cannot build. It is not a
pull request lane: `artifact-trust` runs the gate's four component checks there, and the affected checks cover the rest.

[`native-supervisor.yml`](../../.github/workflows/native-supervisor.yml) installs, promotes, revokes and rolls back a
managed application on a real systemd user service every day at 04:41 UTC and on dispatch. It asks for a GitHub-hosted
machine, because the fleet's job containers have no systemd, and starts the runner's user manager itself. It fails when
there is no manager. macOS and Windows have no lane.
See [native service supervisors](../reference/live-provider-matrix.md#native-service-supervisors).

[`coverage-nightly.yml`](../../.github/workflows/coverage-nightly.yml) runs `pnpm run test:coverage` every day at
01:37 UTC and on dispatch. Twelve shards each measure one twelfth of the test files, two at a time, because the hosted
runners are shared with the merge queue. A last job merges their reports and checks every coverage floor. The merge runs
with `--silent` so replayed blob output does not overflow the hosted log before thresholds are checked. It fails when
a report is missing. `vitest.coverage.config.ts` excludes `**/test/live-*.test.ts` (credential-gated live lanes), so
stand-in provider conformance suites must use another basename, for example
`anonymous-site-live-conformance.test.ts` in `@hobo/cloud-netlify`. With eight shards the slowest
took 573 seconds on a hosted runner (25 December 2026), over the 480-second lane limit; the merge took 88 to 101. It asks
for GitHub-hosted machines, because the floors count tests that start PostgreSQL in Docker.
Signal V2 is raised when a run fails or three days pass without a pass
([scheduled checks](health-monitor.md#scheduled-checks)). No pull request checks coverage: some floors count
tests in other packages, so measuring only the changed package would fail wrongly. `apps/cli` alone reached 86.64% of
statements against its floor of 87% on 23 December 2026, and 87.25% with the other packages' tests.

`agent:check` selects `lint:oracles` for a change to an oracle law or to a source the laws cover.

`standards:check` refuses a root check command that no lane runs unless `LOCAL_ONLY_COMMANDS` in
`scripts/checks/unreached-commands.mts` says why it is local-only. It also refuses a test command, root or
package, that selects no test (`scripts/checks/empty-test-commands.mts`), and a committed pact that no test
replays (`scripts/checks/replayed-pacts.mts`). It refuses tooling that no project type-checks and tooling tests
that no change or schedule starts (`scripts/checks/unchecked-tooling.mts`), a new package test or model file
that its package's `typecheck` leaves out, and a generator whose committed
output nothing compares with it (`scripts/checks/uncompared-generators.mts`).

Other local verification commands include the following.

- `pnpm run verify:state-machines` for model checks and `pnpm run verify:state-machines:tlc` for differential checking.
- `pnpm run test:scripts --manual` and `pnpm run test:root --manual` for the harness tests classified by the test runners.
- `pnpm run test:ci-parity` for the CI parity scenarios.
- `pnpm --filter @hobo/cli run test:release-integration --project development-ceremony` for the operator ceremony and CLI documentation exercises. The ceremony exercises take over `fetch` through `undici`, so keep its version in `apps/cli` equal to the one in `apps/ci`.
- `HOBO_MANUAL_VERIFICATION=1 pnpm --filter @hobo/cd exec vitest run test/evals/owner-ceremony-smoke.eval.test.ts` for the CD owner exercise.

The candidate suites are listed in `apps/cli/test/support/release-integration-test-files.ts`. They include `cd-yard-process-kill-sequence.test.ts`, which kills a production Yard host at each step of a promotion and a recovery. The path lists of the release lanes and the `suites` list in `scripts/test/release-integration-job.test.ts` name the same files, so change them together.

`scripts/test/release-integration-job.test.ts` runs the release-integration lane's scope script in a temporary repository. It copies `scripts/ci/job-scope.mts`, `scripts/ci/affected-lanes.mts` and every file they reach through relative and `#hobo/...` imports, with the root `package.json`, so a helper they start importing is copied too.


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
and with Turbo test-result replay disabled. That space, and that of a job running
one shard, is under `/dev/shm` when it is held in memory and can run a script. Each
command checks this as it starts: it needs 512 MiB for its own files and for those of
each command still running, plus 1.5 GiB of memory for its tests. A command that
finds less keeps its files on disk, where every SQLite commit waits for its file to be
written and a test with a hundred commits runs at the speed of the disk. That is a
temporary directory outside the checkout, even if `TMPDIR` points back to `/dev/shm`.
A notice titled "Workspace tests keep their files on disk" gives the reason for the
first one that does. Suites that rebuild those outputs or
hash them as a source fence run exclusively after the concurrent shard commands.
A suite that starts `hobo-mcp` from source rebuilds them, so the Agent SDK
elicitation eval is fenced with the MCP cold start and the owner ceremony.
The two suites that start a live Rivet engine (`packages/internal/providers/iac/alchemy-rivet`
and `packages/internal/providers/runtime/rivet`) share one mutex: a worker never starts one
while the other runs, and takes the next unrelated command instead. Two engines on one runner
saturated its storage and stalled every other suite on the box (HOBO-1240).
The workspace checkpoint model and the
native Turbo shard fixture cover the build barrier and the worker limit.

The production MCP build consumes the verified CLI image layout. Its narrow
checkout includes the pinned `mise` installer version and lock sidecars so
fallback to a fresh hosted runner can complete preflight. The release sparse
checkout contract and `McpReleaseHandoff` model cover this dependency.

The impact lane builds the CLI dependency graph and agent skills in one Turbo
invocation when using the cache. It still bundles the plugin and checks it on
the candidate commit. Cold validation waits for release tooling before checking
the bundle.

## Validation runner recovery

For a pull request or merge group, CI asks RelayRunner for a fresh runner once
when GitHub reports that the validation job failed without starting any steps.
The retry runs the same validation steps on the same commit. A failed check,
cancelled job, or missing job record fails the gate unless validation succeeded.
`scripts/test/pr-batch-route.test.ts` pins the gate wiring for the retry and
`scripts/test/workflow-job-timeouts.test.ts` pins its shared timeout.

The dependency image recipe digest includes repository paths. When moving the
recipe, verify that the payload, install flags and bucket assignments are
unchanged before refreshing only the digest in `scripts/lib/deps-key.mts`.

## Vulnerable dependencies

The `vulnerable-dependencies` lane runs on pull requests that change `pnpm-lock.yaml`. It compares the
production packages of the base and the head, asks npm for advisories on each package that gained a version,
and fails when an added version has an advisory its package did not already have on the base. An unexpired
entry in [`dependency_advisories.cue`](../../scripts/ci/data-models/dependency_advisories.cue) allows one.

- A new advisory cannot fail a pull request that does not add the affected version. The lane declares
  `"verdict": "outside"`, so it runs in no merge group, not even one validated as a refreshed pull request, and
  cannot fail the queue either. The scheduled
  [Dependency health job](health-monitor.md#dependencies) reports it.
- An added version whose package already had the same advisory on the base passes, because a partial upgrade
  should not be refused. The scheduled job still reports that version.
- An exception names a package and an advisory, not a version, so it also allows other affected versions of that
  package until it expires.
- Development dependencies are not checked.
- When npm does not answer after four tries, the lane fails.

Run it with `node scripts/ci/dependency-advisories.mts --base=origin/main`.

## Seven-day wait on new versions

The `release-age` lane runs on pull requests that change `pnpm-lock.yaml`. It compares the lockfile with the
base and reads from npm when each added `name@version` came out. Development dependencies count too.

| Result | When | Exit |
| --- | --- | --- |
| Refused | an added version is less than seven days old, npm gives no publish time for it, it does not come from the npm registry, or an exception names a version the lockfile does not hold | 1 |
| Unknown | npm did not answer after four tries | 2 |
| Passed | every added version is at least seven days old or has an exception | 0 |

- Unknown blocks the pull request. Passing it would let anyone skip the wait during an outage, and a re-run
  settles it once npm answers.
- The lane declares `"verdict": "outside"`, so it runs in no merge group. Each pull request in a group was
  checked on its own, and an npm outage should not empty the queue.
- A version already on the base is ignored, unless its `resolution` line changed.
- Versions only get older, so a pull request that passed does not fail later because of age. For the same
  reason, the lane does not fail when an exception's version turns a week old. The scheduled
  [Dependency health job](health-monitor.md#dependencies) reports that exception as D3.

An exception is for a security fix that cannot wait. Add it to
[`release_age.cue`](../../scripts/ci/data-models/release_age.cue) in the pull request that adds the version, and
delete it once that has merged, once the version is a week old or the lockfile no longer holds it. It names the exact
version, the advisory and a reason of at least 30 characters:

```cue
exceptions: [
	{
		package:  "example"
		version:  "3.0.1"
		advisory: "GHSA-2222-3333-4444"
		reason:   "fixes a request smuggling bug that our public relay is exposed to"
	},
]
```

Run it with `node scripts/ci/release-age.mts --base=origin/main`. To replay an old change, add
`--head=<commit> --as-of=<ISO time>`. Replayed at its merge time, #6755 is refused for 15 of the 50 versions it
added.

## Fleet on nats-server and an iroh relay

The `fleet-integration` lane runs on pull requests that change the fleet's authority, core, NATS or p2p
package. It runs the NATS suites, the authority's restore and rotation suites and the p2p suite, which those
packages' own `test` scripts exclude. `nats-server` comes from `mise.toml`; the iroh relay is a download
fetched with `fetchPinned`, which refuses other bytes than the pinned digest names, so the lane lists GitHub under
`downloads`. A merge group runs the lane only when it is validated as a refreshed pull
request.

## Fleet sandboxes on gVisor

The `fleet-sandbox` lane runs on pull requests that change the fleet's agent, authority, core or NATS package, or
the code that starts a GitHub job in a sandbox. It starts real sandboxes on the gVisor release that the agent pins
and checks by SHA-512 (`packages/internal/fleet/agent/src/sandbox/runtime-provision.ts`):

- As the job's own user, without root: the isolation suite, the test that enrolls a device and runs its owner's job,
  and the start fence that stops a fork's job.
- As root: the isolation suite again, because the agent limits a rootful sandbox with cgroups and a rootless one
  through gVisor.

The lane took 83 to 89 seconds on a GitHub-hosted machine (2026-12-26).

The lane fails when no sandbox starts and when a test is skipped. It asks for a GitHub-hosted machine through
`needs.docker`. It starts no container, but needs that machine's kernel and passwordless `sudo`, first to allow
unprivileged user namespaces and then to run as root. Its verdict is `outside`, because one check reaches
`example.com` through the sandbox's egress proxy and the test image comes from Docker Hub. So it runs in no merge
group. It does not cover Kata, macOS or an operator's own `runc` or `crun`.

[`fleet-integration.yml`](../../.github/workflows/fleet-integration.yml) runs this lane and `fleet-integration` every
day at 02:53 UTC and on dispatch, so a change outside their paths cannot break them for long. Signal V2 is raised when
a run fails or three days pass without a pass ([scheduled checks](health-monitor.md#scheduled-checks)). No lane runs
`pnpm run fleet:soak`, which needs Docker and ten minutes, or `pnpm run fleet:verify`, which runs every fleet
outcome.

## CLI and tenant stores on PostgreSQL

The `cli-postgres` lane runs on pull requests that change the CLI's CD store, its hosting budget authority,
hosted tenant billing, the metered hosted host, the tenant lifecycle, the CI relay's plan host client or the packages
those build on. It starts the PostgreSQL 16 image that `data-live` pins
and runs the CLI's four suites that need a server, and the tenant erasure and deployment quota suites of
`tools/control-plane-integration`. It also starts the Valkey image that `kv-live` pins and runs the relay's plan host
suite against both servers: an outage before a job and as one ends, a lost cache and repeated calls. Workspace shards
skip them. The lane fails when a test is skipped. A merge group runs it only when it is validated as a refreshed pull request.

It is separate from `data-live` because the CLI's imports would select that lane on 49 of the last 60 changes
to `main` instead of 24 (measured on 2026-12-23).

## Better Auth on PostgreSQL

The `better-auth-postgres` lane runs on pull requests that change `@hobo/identity-better-auth`,
`@hobo/packs-better-auth`, the Better Auth tests of `@hobo/iac-alchemy` or the PostgreSQL code under them. It
starts the PostgreSQL 16 image that `data-live` pins and runs the session store and store migration suites, and
the suite that shares sessions between server processes. Workspace shards skip all three for want of a server.
The lane fails when a test is skipped. It lists GitHub under `downloads`, because the root Vitest config fetches the
pinned wasmtime. A merge group runs it only when it is validated as a refreshed pull request.

## Live Valkey and Dapr

The `kv-live` lane runs on pull requests that change `@hobo/data-kv`, `@hobo/data-upstash`,
`@hobo/runtime-dapr` or code their live suites import. It copies `valkey-server` and `daprd` out of digest-pinned
images. It runs the first two packages' Redis-protocol suites against Valkey, and the Dapr actor journal's suites
against two `daprd` sidecars that keep their state in Valkey. The workspace shards skip those suites, because
their runners have no server.

The lane took 26 seconds in its first run, before the Dapr suites joined; those take about 15 seconds. It fails
when an image or a binary is missing, and when any of those tests is skipped. To run the same tests locally, put
`valkey-server` or `redis-server` on `PATH`, or name one in `HOBO_VALKEY_SERVER_BIN`. The Dapr suites need
`HOBO_VALKEY_SERVER_BIN` and `HOBO_DAPRD_BIN`. The lane sets
both variables, so `standards:check` needs no `GATE_DECLARATIONS` entry for them.
