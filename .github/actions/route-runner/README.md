# Route runners

The first job of every routed workflow. It picks the runner label the run's
jobs ask for: the hobo fleet, an enrolled local box, or GitHub-hosted. The
action never fails. When the script cannot run, GitHub-hosted is chosen,
because this step is running there.

## What decides

1. **The routing slip**. The
   box relay writes it to `refs/hobo/routing-slip`. The script reads it with
   the job's own token and `contents: read`: `GET /git/ref`, then
   `GET /git/commits`, three seconds in all. A call GitHub answers with
   429 or a 5xx, or drops, is tried up to three times in all inside those
   three seconds, after GitHub's `Retry-After` when it fits, else after
   250 ms and then 500 ms; any other answer is final. A slip that has not expired,
   names this repository and names only labels in
   `runnerRouting.labels` decides the run's class (`pr`, `fork` or `trunk`).
2. **The queue rule**, when there is no usable slip. It reads GitHub's queue
   as before slips, and a `hobo-ci-route-fallback` warning says why.

The box's issuer computes each class's reason from `fleetVerdict` on its
local fleet view:

| Verdict | Slip reason | Route |
|---|---|---|
| `OPEN` | `fleet-open` | the fleet |
| `BUSY` | `fleet-busy` | the fleet. A box that is only busy is never refused (R4) |
| `NO_MEMBER` | `no-node` | refused: the local box when enrolled, else GitHub-hosted |
| `NO_CAPACITY` | `no-capacity` | refused, the same way |

There is no verdict fetch from the route job, and no repository variable,
input or environment variable carries routing. The slip carries no slot
count, so shard planning reads none from it.

## Capacity order for batches

Merge groups of `hobo-ci.yml` and `release-hobo.yml`, and same-repository pull
request batches that find GitHub-hosted runners saturated, take the first rung
with idle capacity:

1. `hobo-trunk` (merge groups; pull requests only with `runnerRouting.box.trunkLend`).
2. `hobo`, when an online runner is idle on the runner page or the queue shows
   it picking jobs up, and the pool is not saturated.
3. The enabled external capacity in `.hobo/ci.json`
   (`runnerRouting.externalPools` and every `integrations` entry), the one with
   the most idle runners first, then the one with the most prepaid minutes left.
   An on-demand pool in `runnerRouting.externalPools` (Agent37 provisions one
   runner per queued job, up to `maxRunners`; the Hostinger ARC scale set
   `hobo-arc` scales the same way up to its `maxRunners` of 4) is always capped by its open
   slots: `maxRunners` minus the jobs waiting for its label and the jobs
   running on it, read from the Actions jobs API the route token can read. A
   job whose status is not `completed` counts as running. A recent pickup does
   not lift the cap: with no slot open the pool gets nothing. An open slot is
   a coarse admission gate, not a reservation for the batch: one admission
   sends every job of the batch that takes its runner from the route output to
   the pool. While GitHub-hosted is saturated, an open slot counts as capacity
   without an idle registered runner or a recent pickup. The runner list needs
   `administration: read`, which the route job's token lacks, so on-demand
   slots are what keep a saturated batch off `ubuntu-24.04`. A pool with an
   unreadable job queue or every slot held gets no batch.

   Every external candidate also carries a health score from the last hour of
   CI telemetry on its label (`poolHealth`): pickups within
   `runnerRouting.queue.maxWaitSeconds` count as timely, later pickups as slow,
   and jobs cancelled after waiting that long without a runner as abandoned.
   The score sets the pool's share of traffic, and each run is admitted or not
   by a deterministic sample of its run id (`trafficSample`):

   | State | When | Share |
   | --- | --- | --- |
   | `down` | any job (the fleet probe's included) waits past `maxWaitSeconds`, the last outcome was an abandoned job, no pickup was timely, or `FAILED_AT_START_LIMIT` (2) jobs failed within `FAILED_AT_START_SECONDS` (60) of starting with no job sustained since, as Boat's jobs do once its plan's sandbox starts are used up | 0 |
   | `degraded` | timely pickups are under 90% of outcomes | the timely fraction |
   | `unproven` | no outcome in the hour and no idle runner on the runner page | 25% |
   | `healthy` | 90% or more timely, or an idle runner on the runner page | 100% |

   Ranking weighs free slots by the share, so work spreads toward the
   healthiest capacity. A non-healthy pool prints a `hobo-ci-pool-health`
   notice with its counts and whether this run was admitted. The fleet probe's
   own runs are read from the probe workflow's run list, newest and still
   queued, so a probe job stuck on a down label stays in view after it falls
   off the newest hundred runs. Every external pool has a probe job
   (`<label> picks a job up`); `scripts/test/routing-replay.test.ts` fails
   when one does not. `scripts/ci/routing-replay.mts` measures these rules
   against recorded Actions history (see `scripts/ci/README.md`).
   Verified idle runners rank above on-demand slots.
4. `ubuntu-24.04`, after the repository is verified public.

A fork never receives a fleet or external label.

In a merge group, the candidate's `boat-refusing.sh` runs before routing and
reads the `boat` jobs of the last 40 `hobo-ci.yml` merge-group runs from the past
24 hours, newest first. The window spans Boat's daily sandbox allowance, so a
pinned queue keeps its evidence until Boat recovers. When `FAILED_AT_START_LIMIT`
(2) of them failed within `FAILED_AT_START_SECONDS` (60) of starting with no job
sustained since, it prints a `hobo-ci-boat-refusing` notice, the route step is
pinned to `fleet`, and the explicit `route: boat` step for the PR impact plan
and Scripts tests is skipped, so the whole merge group runs on the prepaid fleet,
or on `ubuntu-24.04` when the fleet route cannot verify a runner.

The queue view reads the three newest `fleet-probe.yml` runs that probed
something. A probe run whose jobs were all skipped (the `workflow_run` and
`pull_request_target` triggers) carries no pickup evidence and is passed over.
Without this, two skipped runs could hide a cancelled probe that waited 18
minutes for `hobo-arc`, and an on-demand pool that started no job looked like
four open slots.

Any other run the queue rule sends away from the fleet (refusedBy `queue`)
takes rung 3 before `ubuntu-24.04`: the eligible external capacity with the
most idle runners, under the same prepaid rules and health shares. Each on-demand pool (Agent37,
Hostinger ARC) qualifies there with a recent pickup and an open slot under the same cap. This
rung prefers the prepaid Agent37 pool even when GitHub-hosted is idle, because
the health monitor's H8 signal counts `ubuntu-24.04` minutes against its
paid-minute budget. Its route notice keeps refusedBy `queue` and names the
external tier and runner.

The route job spends only prepaid capacity. `EXTERNAL_PROVIDER_SPEND` in
`scripts/ci/route-runner.mts` records how each provider is paid:

| Provider | Paid by | Eligible when |
|---|---|---|
| `agent37` | prepaid wallet | it has idle capacity, unless a balance reader reports it spent |
| `arc` | prepaid Hostinger VPS (`prepaid-host`) | its pool has an open slot; no balance reader is asked, since nothing is billed per minute |

An `externalPools` entry whose first label is the `runsOn` of a kubernetes
scale-set provider in any environment's policy routes as `arc`
(`externalPoolProvider`); every other pool routes as `agent37`, and only
Agent37 pools are offered to the PR batch's `observeAgent37Pool` observer.
| `jog` | prepaid credits | as above, on private repositories only |
| `boat` | plan-included time, then a prepaid wallet | it has idle capacity, unless a balance reader reports it spent |
| `blacksmith`, `depot` | usage billed after the fact past included minutes | the provider ledger leaves at least one included minute, read within three hours |

The script's own entry point installs the provider ledger as its balance
reader (`PrepaidObserver`). `.github/workflows/provider-ledger.yml` runs
`scripts/ci/provider-ledger.mts` every hour with the workflow token: it sums
this calendar month's (UTC) job minutes on each integration label that sets
`includedMinutesPerMonth`, from GitHub's own job history, and writes the totals
to the commit message at `refs/hobo/provider-ledger`. No provider credential is
read. Each GitHub read is tried up to `READ_ATTEMPTS` (5) times when GitHub
answers 429 or 5xx, does not answer, or fails while its response body is being read, waiting 1, 2, 4 and 8 seconds (or the
longer `Retry-After`, capped at 30 seconds) between attempts. A 403 that
carries `Retry-After` (GitHub's secondary rate limit) is retried the same way;
any other client error fails that read at once. A read that fails while the
scan is walking runs stops the scan there: the runs already counted are kept,
the ledger is written with `observedAtMs: 0`, and the job warns with the error. A run's jobs are listed `JOB_PAGE_SIZE` (50) at a time, up to
`MAX_JOB_PAGES_PER_RUN` (10) pages. Its actions are pinned in `.github/workflows/actions.lock` like every
other workflow's. The route job reads that ref and allows a metered label only while
`includedMinutesPerMonth` minus the counted minutes minus a reserve of
`LEDGER_RESERVE_MINUTES_PER_SLOT` per concurrent slot leaves a minute, and the
ledger is for this month and at most `LEDGER_MAX_AGE_MS` (75 minutes, one scan
and a margin) old. `maxConcurrency` should be the provider plan's own limit on
jobs at once, which bounds what can run between scans. The scan lists runs in
one-hour windows from its cursor, counts each run once when it finishes (runs
still in progress are counted up to now and kept as open run ids), and treats a
label it has not counted as unknown, not unused. A run behind the cursor that
is queued or running again (a re-run) is reopened and counted again when it
finishes, which can only over-count. The ledger sees this repository only:
included minutes are per provider account, so another repository using the
same labels needs headroom left in `includedMinutesPerMonth`. A ledger that has not caught
up with the month's runs, or found a window with more than the 1,000 runs
GitHub will list, is written with `observedAtMs: 0`, which reads as stale. A metered integration with no `includedMinutesPerMonth` has no evidence
and is refused. Boat is not metered: its plan time is spent first and the rest
comes from a prepaid wallet, so the ledger does not count it.

Integrations are on-demand in the same way, under the same saturation rule:
their slots are `maxConcurrency` (default 2) minus the jobs waiting for or
running on the label, and one seen picking a job up counts as one verified idle
runner, still capped by those slots. On top of that an integration is used only
after a runner has been seen on it: a pickup in the queue or a pickup the ledger recorded
within 26 hours. The same workflow sends one empty job to each ledger label
that still has minutes left once a day (05:41 UTC, or `probe: true` on a
dispatch) to keep that record. Refusals are `hobo-ci-prepaid-refusal` warnings that name the
provider and why (`unverified`, `exhausted`, `stale`, `observer-failed`,
`public-repository`, `no-recent-pickup`). A Boat dispatch (`route: boat`)
is refused only when a balance reader reports Boat's credit spent, stale or
unreadable.
`scripts/test/runner-integrations-enabled.test.ts` keeps every committed
integration enabled.

## Nothing installed

The script runs from a sparse checkout with Node only. It imports
`scripts/ci/runner-routing.mts` and nothing else, and no package source, so a
rename inside a package cannot stop it. Every routed workflow checks out:

```text
.github/actions/route-runner
scripts/ci/route-runner.mts
scripts/ci/runner-routing.mts
.hobo/ci.json
```

A checkout at the trusted routing base (`.ci-trusted`) runs the base
revision's script. A base from before the fleet consolidation still imports
`packages/ci/core/src/fleet-overflow.ts`, so those checkouts also list that path;
at a base without the file the line checks out nothing.

`scripts/test/route-runner.test.ts` checks each routed workflow against the
files the script loads, and runs the script from a copy of only those files.

## Retired variables

`scripts/lint-actions.ts` refuses, in every workflow, action and installable
template, any repository variable whose name starts with `HOBO_CI_`, and every name on
ADR-0181's routing list as an input, output or environment variable. Whole
families count as routing: every `HOBO_CI_FLEET_*` and `HOBO_CI_LOCAL_*` name,
and the NATS and mesh settings of the retired relay mesh. The retired names
themselves are listed once, in `runnerRouting.retiredVariables` of
`.hobo/ci.json`, which the relay deletes at cutover. The devcontainer passes
none of them through.

The agent plugin integration test builds the real plugin, so it carries a 120-second timeout instead of the 10-second default that a loaded shard exceeded.
