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

Merge groups of `hobo-ci.yml` and `release-hobo.yml` consider registered
fleet labels by measured free slots, after price and health admission:
`hobo-trunk`, the general `hobo` pool, an enrolled local box, Agent37, Boat,
Hostinger ARC, and the other enabled external integrations in `.hobo/ci.json`.
The selector prefers the cheapest available price class, then proven pools,
then fresh completion estimates before a weighted draw. A second route ask
cannot override the first. Same-repository pull-request batches that find
GitHub-hosted runners saturated still keep `hobo-trunk` off-limits unless
`runnerRouting.box.trunkLend` is set, then score the remaining pools the same
way: `hobo` (while it is not CPU-saturated and shows an idle runner or a recent
pickup), Agent37, Hostinger ARC and every enabled integration enter one draw
(`divertSaturatedPrBatch`); `hobo` is no longer tried first.

For a saturated PR diversion, the draw first considers unclaimed slots: free
slots minus jobs already waiting on a registered pool's label. An on-demand
pool's open slots already exclude its waiting and running jobs. If no admitted
unclaimed pool is available, or the queue cannot be read, the selector uses the
observed pools as a fallback. The same price and health rules still apply.
An enabled non-metered integration with no recent pickup can be sampled at
25% for this diversion after its prepaid admission succeeds; metered pools
still require their normal pickup and ledger evidence.

A pool is eligible while it has at least one free slot and is `healthy`, or
`unproven` with an idle registered runner on the runner page (the idle runner is
the evidence; waiting for a pickup record first would starve a quiet fleet).
`down` and CPU-saturated or prepaid-ineligible pools get zero share. `degraded`
pools are sampled at their traffic share when no proven pool in the same price
class has a free slot. An `unproven` pool with no idle runner on the page is
excluded except for the non-metered PR diversion sample described above. The
route job's token lacks `administration: read`, so in production the
runner list is usually unreadable. Then a fleet or peer pool that is not `down`
counts one slot (`UNREADABLE_RUNNER_PAGE_SLOTS`) instead of zero, and the local
box counts one only with a timely pickup on record; stuck, abandoned and
failed-at-start evidence still takes a pool to zero. Ties break by a capacity-weighted draw on the run
id (`pickEqualCapacityPool`), independent of input order. Jobs request the
label the chosen pool actually serves. When no fleet pool has capacity, the
route uses GitHub-hosted `ubuntu-24.04` so jobs do not stall; that is "no
fleet capacity," not a Boat-specific fallback.

A slot is a coarse gate for one job, and a batch is many jobs. A merge-group
batch is admitted only to a pool that can plausibly absorb it (`BatchDemand`
in `selfHostedLadder`), whether GitHub-hosted is idle or busy:

- The batch's demand is the most jobs one of the workflow's last
  `BATCH_DEMAND_RUNS` (5) merge-group runs asked a runner for, the route job
  and skipped jobs left out (`readBatchDemand`).
- Jobs already waiting on a pool's label have claimed its slots, so they come
  off its free slots; an on-demand pool's open slots already leave them out.
- Each batch deciding at the same time (`undecidedAhead`, the routed runs that
  started in the 60 s before this one and have not chosen yet) saw the same
  slots, so it counts as one more batch of the same demand.
- A pool is admitted when its unclaimed slots finish that demand within
  `BATCH_WAVE_LIMIT` (2) waves: `unclaimed × 2 ≥ demand × deciding batches`.
  A merge-group shard runs 10 to 15 minutes on a self-hosted pool and the
  merge queue evicts a group whose checks wait past 16 minutes, so the second
  wave starts inside that timeout and a third would not.
  A pool that does not fit logs `<label> cannot absorb the batch` and drops
  out of the draw; the others are drawn by their unclaimed slots.

When no pool fits, the batch goes to GitHub-hosted `ubuntu-24.04` with
`refusedBy: none` and no fallback warning: that is a capacity decision, not a
fallback. A busy hosted queue still picks a batch up within minutes; a pool
with one free slot runs a 14-job batch four at a time behind a 9 to 16 minute
pickup. The single slot an unreadable runner page assumes
(`UNREADABLE_RUNNER_PAGE_SLOTS`) never fits a Fabric batch on its own. On
2026-12-04 three concurrent merge-queue batches were each sent to `hobo` or
`hobo-trunk` on that one assumed slot while GitHub-hosted was idle, and 14
jobs of each were still waiting 15 minutes later (the recording in
`scripts/test/fixtures/routing-replay/` replays it). On 2026-12-05 run
47452986766 was sent to `hobo` on its one idle runner because the fit then
applied only while GitHub-hosted was idle; its 14 jobs sat queued past the
merge queue's check timeout. Only when the demand cannot be read is no fit
required, and no pool is disabled or pinned by the fit. The regressions
`batch-respects-wave-limit` (hosted idle) and
`batch-fits-pool-while-hosted-busy` (hosted busy), in
`scripts/test/routing-regression.<name>.property.test.ts`, hold the
fit, and `verify-ci-pool-routing` checks that each fails with its fix reverted.

The enabled external capacity
(`runnerRouting.externalPools` and every `integrations` entry) is scored in
that same draw:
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

   Every candidate also carries a health score from the last hour of
   CI telemetry on its label (`poolHealth`): pickups within
   `runnerRouting.queue.maxWaitSeconds` count as timely, later pickups as slow,
   and jobs cancelled after waiting that long without a runner as abandoned.
   A `healthy` pool, or an `unproven` one with an idle runner on the page, is
   eligible for the equal-capacity draw. `degraded` and other `unproven` pools
   are sampled fallbacks at their share when nothing proven has a slot:

   | State | When | Share |
   | --- | --- | --- |
   | `down` | any job (the fleet probe's included) waits past `maxWaitSeconds`, the last outcome was an abandoned job, no pickup was timely, or `FAILED_AT_START_LIMIT` (2) jobs failed within `FAILED_AT_START_SECONDS` (60) of starting with no job sustained since, as Boat's jobs do once its plan's sandbox starts are used up | 0 |
   | `degraded` | timely pickups are under 90% of outcomes | the timely ratio, fallback only |
   | `unproven` | no outcome in the hour | its free slots with an idle runner on the page, else 25% as a fallback |
   | `healthy` | 90% or more timely pickups | its free slots |

   A non-healthy pool prints a `hobo-ci-pool-health`
   notice with its counts and that this run was not admitted. The fleet probe's
   own runs are read from the probe workflow's run list, newest and still
   queued, so a probe job stuck on a down label stays in view after it falls
   off the newest hundred runs. Every external pool has a probe job
   (`<label> picks a job up`); `scripts/test/routing-replay.test.ts` fails
   when one does not. `scripts/ci/routing-replay.mts` measures these rules
   against recorded Actions history (see `scripts/ci/README.md`).
   Verified idle runners rank above on-demand slots.
4. `ubuntu-24.04`, after the repository is verified public.

A fork never receives a fleet or external label.

A requested or committed `route: boat` / pin to Boat is treated as `auto`, so
it cannot override the equal-capacity choice or force work onto Boat when
another healthy pool has slots, or when Boat is down.

The queue view reads the three newest `fleet-probe.yml` runs that probed
something. A probe run whose jobs were all skipped (the `workflow_run` and
`pull_request_target` triggers) carries no pickup evidence and is passed over.
Without this, two skipped runs could hide a cancelled probe that waited 18
minutes for `hobo-arc`, and an on-demand pool that started no job looked like
four open slots.

Any other run the queue rule sends away from the fleet (refusedBy `queue`)
is scored in the same equal-capacity draw before `ubuntu-24.04`, under the
same prepaid rules. Each on-demand pool (Agent37, Hostinger ARC) qualifies
there only while it is healthy, has a recent pickup, and has an open slot
under the same cap. The route notice keeps refusedBy `queue` and names the
chosen tier and runner.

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
to the commit message at `refs/hobo/provider-ledger`. It reads the jobs only of
runs whose workflow file uses `route-runner` or names a counted label, or whose
workflow file it cannot find; other runs only move its cursor, so they spend
none of the 3,000 runs one scan may read. It reads the jobs of up to eight runs
at once and starts no new read once six minutes have passed, so one run catches
a backlog of several hours up within the job's ten-minute limit. Each GitHub read is
retried up to five times on a 429, a 5xx or a rate-limited 403, honouring
`Retry-After` and otherwise backing off from one second to at most 30, and the
refused response's body is released before each retry; a read
that still fails (including the re-read of runs left open, whose ids stay open for the next scan) stops the scan with a warning,
keeps the progress already counted and fails the job once the ledger is written.
If writing the ledger is refused, the job warns that progress was not saved,
offers no label to probe and fails.
The workflow token's hourly request budget is shared with routing, so the scan
pauses, keeping its progress and without failing, once GitHub reports fewer
than 300 requests left; the next run resumes it. Catch-up runs dispatched by
hand should be at least an hour apart. No provider credential is read. Its actions are pinned in `.github/workflows/actions.lock` like every
other workflow's. The route job reads that ref and allows a metered label only while
`includedMinutesPerMonth` minus the counted minutes minus a reserve per
concurrent slot leaves a minute, and the ledger is for this month and at most
`LEDGER_MAX_AGE_MS` (three hours, the age limit of any prepaid evidence) old.
The reserve is `LEDGER_RESERVE_MINUTES_PER_SLOT` (120 minutes) for a ledger up
to `LEDGER_SCAN_INTERVAL_MS` (75 minutes, one scan and a margin) old and grows
in proportion to its age past that, 288 minutes per slot at three hours, so a
slot that ran without pause since the scan is still covered with the same
margin when the hourly scan does not start on time. GitHub drops many of the
hourly scheduled scans, so the stranded-run sweep dispatches one whenever the
newest successful scan is more than 50 minutes old (see `scripts/ci/README.md`). A scan that stops before reaching the present (its run or
time budget, the request reserve, or a failed read after the re-runs behind the
cursor were read) still publishes its totals, observed as of its cursor's
creation time instead of the scan's own time: everything created up to the
cursor is counted, and every uncounted job belongs to a run created after it,
so the totals bind exactly as a complete scan taken at that moment would. A scan
that could not read those re-runs publishes `observedAtMs: 0`, which routing
refuses. `maxConcurrency` should be the provider plan's own limit on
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
within 26 hours. In the saturated pull-request divert only, a non-metered
integration with no such pickup (Boat has no probe job and no ledger, so it
could never earn its first pickup) is not refused: it is a sampled pool at its
unproven 25% share, drawn only when no proven pool has unclaimed slots; its
first pickups make it proven, and failed starts take it to `down`. Metered
integrations keep the refusal and earn pickups from the ledger probe. The same workflow sends one empty job to each ledger label
that still has minutes left once a day (05:41 UTC, or `probe: true` on a
dispatch) to keep that record. Refusals are `hobo-ci-prepaid-refusal` warnings that name the
provider and why (`unverified`, `exhausted`, `stale`, `observer-failed`,
`public-repository`, `no-recent-pickup`). A requested `route: boat` is treated as `auto` and enters the same
equal-capacity draw; Boat is refused when it is not healthy, has no free
slot, or a balance reader reports its credit spent, stale or unreadable.
`scripts/test/runner-integrations-enabled.test.ts` keeps every committed
integration enabled.

## Nothing installed

The script runs from a sparse checkout with Node only. It imports
`scripts/ci/runner-routing.mts` and the pool-routing engine
`scripts/ci/pool-routing.mts` and nothing else, and no package source, so a
rename inside a package cannot stop it. Every routed workflow checks out:

```text
.github/actions/route-runner
scripts/ci/route-runner.mts
scripts/ci/runner-routing.mts
scripts/ci/pool-routing.mts
.hobo/ci.json
```

A checkout at the trusted routing base (`.ci-trusted`) runs the base
revision's script. A base from before the fleet consolidation still imports
`packages/ci/core/src/fleet-overflow.ts`, so those checkouts also list that path;
at a base without the file the line checks out nothing.

`scripts/test/route-runner.test.ts` checks each routed workflow against the
files the script loads, and runs the script from a copy of only those files.

## Retired variables

`scripts/checks/lint-actions.ts` refuses, in every workflow, action and installable
template, any repository variable whose name starts with `HOBO_CI_`, and every name on
ADR-0181's routing list as an input, output or environment variable. Whole
families count as routing: every `HOBO_CI_FLEET_*` and `HOBO_CI_LOCAL_*` name,
and the NATS and mesh settings of the retired relay mesh. The retired names
themselves are listed once, in `runnerRouting.retiredVariables` of
`.hobo/ci.json`, which the relay deletes at cutover. The devcontainer passes
none of them through.

`route=boat` is not a pin: the action logs `hobo-ci-route-boat-ignored` and routes the run as `auto`, so no job condition keys on it and a failed route follows the normal `auto` fallback. A jobs page that cannot be read for one run is skipped as missing evidence rather than failing the whole queue read.
