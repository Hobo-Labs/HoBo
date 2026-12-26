---
name: verify-ci-queue-recovery
description: Verify that merge queue recovery cancels every merge-group run whose entry was replaced or left, never a live one, even when every hosted runner is busy, and that pull request jobs leave hosted runners for merge groups, releases and monitors.
---

# CI queue recovery

**Property:** No recovery pass cancels a run whose entry is still queued, or a run younger than two minutes (`LiveRunNeverCancelled`, `YoungRunNeverCancelled`). Every pending run whose entry has gone stops being pending once any Fabric wakeup follows, even when every runner slot starts full (`DeadRunsEnd`).

**Property:** While pull requests keep arriving, every merge group lands, every release finishes, every waiting monitor starts, and pull request jobs keep starting (`MergeGroupsLand`, `ReleasesFinish`, `MonitorsRun`, `PullRequestsRun`).

**Why:** On 2026-12-23 all 20 hosted slots were busy while replaced merge-group runs queued for them. Recovery ran as two chains of passes sharing one lock, and only the merge-group completion chain cancelled orphans. Run 51262452068, which skipped that step, held the lock from 06:07:00Z to 06:17:39Z while it waited for a runner. Run 51262477125, which would have cancelled orphans, was ready at 06:08:20Z, waited for the lock, then for a runner, and started at 06:23:36Z.

On 2026-12-26 about 40 pull requests opened at once. From 04:38Z to 05:15Z their jobs held 11 to 17 of the 20 hosted slots. Three merge groups whose checks had passed waited 9.5 to 19 minutes for a runner for "PR impact gate", other groups waited up to 22 minutes for a part, and nothing landed until pull request runs were cancelled by hand.

## Covered code

- `.github/workflows/merge-queue-reaper.yml`: the `concurrency` group each wakeup joins and the condition on the orphan step.
- `scripts/ci/merge-queue-reaper.mts`: which runs are orphans, the minimum age and the wait for a young orphan.
- `scripts/test/merge-queue-reaper.test.ts`: evaluates the workflow's expressions for each wakeup and requires the constants in `models/QueueRecovery.cfg` to match. The workflow from before the fix is its negative control.
- `scripts/test/merge-queue-reaper.property.test.ts`: runs the reaper over random queue states for the same three properties.
- `.github/workflows/hobo-ci.yml`: the job-level `concurrency` groups that hold pull request jobs on `ubuntu-*` runners to 15 slots.
- `scripts/test/ci-fabric-concurrency.test.ts`: evaluates those groups for 200 runs of 200 pull requests and every part, and requires the slots, the runner limit, the largest split and the monitors to equal the constants in `models/RunnerShare.cfg`. Dropping a job's group, or its `queue: max`, fails it. Ten runs in a row must take ten slots; keyed by pull request number, ten runs of one pull request take one.

## Run

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-ci-queue-recovery
```

## Model

`QueueRecovery.tla` has runner slots shared by other jobs, merge-group runs and recovery passes. A request makes older runs of the same pull request dead. An entry can also leave without a replacement. Each wakeup joins the chain its concurrency group names. A chain keeps one active pass and only the newest waiting wakeup. All chains share one lock. A pass reads the queue when it gets a slot and cancels when it ends.

Bounds: two pull requests, three merge-group runs, two slots, 745,607 states. The negative controls use two runs and one slot.

`RunnerShare.tla` has 20 runners. Pull request jobs arrive without end and hold at most `PullRequestSlots`. Each monitor can wake again as soon as it ends. A merge group plans, runs its parts and then its gate, and each step needs a runner. The model has two merge groups of eight parts and one release, 919,276 states. The negative controls use one group of two parts.

A capped job waits in its concurrency group before it asks for a runner, and it keeps its slot from the moment it asks until it ends. No job waits for a second slot, so slots cannot deadlock. A job that waits long for a runner does keep the next job in its slot waiting, which is why the gate has five slots: with one, on 2026-12-26, a gate that waited over five minutes for a runner held back three others. `queue: max` keeps up to 100 waiting jobs per slot, and GitHub cancels a job that arrives after that. A cancelled job fails "PR impact gate". It cannot pass it.

## Fairness assumptions

- A job that holds a slot ends. `timeout-minutes` and GitHub's six-hour limit bound it.
- A recovery job waiting on `ubuntu-latest` gets a slot if slots keep coming free. GitHub does not serve jobs strictly oldest first, so the model does not assume an order.
- A pass waiting for the lock gets it if the lock keeps coming free.
- Runs grow old, and GitHub delivers `workflow_run` events.

- In `RunnerShare`, a waiting job starts if a runner stays free. GitHub documents no order between waiting jobs, so the model assumes none.

In `QueueRecovery`, not assumed: that a merge-group run ever gets a runner, that another merge-group run completes, that other wakeups arrive, or that `schedule` ever fires.

## Negative controls

`tests/model-mutations.mts` requires a counterexample to the named property from each:

| Design | Breaks |
| --- | --- |
| The workflow before HOBO-1261: two chains, only completions cancel orphans | `DeadRunsEnd` |
| Every wakeup cancels orphans, but a pass leaves a run younger than two minutes | `DeadRunsEnd` |
| One chain in which a pull request completion cancels nothing | `DeadRunsEnd` |
| Work that holds a slot never ends | `DeadRunsEnd` |
| Cancelling runs on the word of the queue's ref listing | `LiveRunNeverCancelled` |
| Ignoring the minimum age | `YoungRunNeverCancelled` |
| Pull request jobs may hold all 20 runners, as before the cap | `MergeGroupsLand`, `ReleasesFinish`, `MonitorsRun` |
| Pull requests and monitors together may hold all 20 (18 slots) | `MergeGroupsLand`, `ReleasesFinish` |
| Monitors alone may hold every runner | `PullRequestsRun` |

## Limits

- `DeadRunsEnd` says eventually, not how soon. A pass still needs a hosted runner, so a dead run can take a slot before the pass does.
- When an entry leaves and no Fabric run is requested or completes afterwards, nothing wakes recovery but the schedule, which GitHub often drops. The property excludes that case.
- A run is one unit of work in the model, not a set of jobs. GitHub API failures and stale answers are not modelled.
- The model is bounded. It is not a proof for every number of runs and slots.
- `RunnerShare` treats merge groups and releases as finite. Enough of them at once can still make each other wait. In a variant where merge groups keep returning, a monitor or a release can wait forever, because nothing caps merge groups. It also says eventually, not within the queue's 45 minutes.
- The 20 runners are the account's limit, inferred from observed use. Jobs of other repositories in the account share it and are not modelled.
- GitHub was observed to hold jobs back for a slot on 2026-12-26: three gates stayed `pending` while the gate of run 51920577619 was `queued`. Its order between waiting jobs is not known.

## Keep in sync

When a workflow's groups or conditions change, the script test names the constant that differs. Update `models/QueueRecovery.cfg` or `models/RunnerShare.cfg` to the new value and run the check again. If the model then fails, the change is wrong.
