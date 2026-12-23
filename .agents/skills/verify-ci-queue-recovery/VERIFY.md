---
name: verify-ci-queue-recovery
description: Verify that merge queue recovery cancels every merge-group run whose entry was replaced or left, never a live one, even when every hosted runner is busy.
---

# CI queue recovery

**Property:** No recovery pass cancels a run whose entry is still queued, or a run younger than two minutes (`LiveRunNeverCancelled`, `YoungRunNeverCancelled`). Every pending run whose entry has gone stops being pending once any Fabric wakeup follows, even when every runner slot starts full (`DeadRunsEnd`).

**Why:** On 2026-12-23 all 20 hosted slots were busy while replaced merge-group runs queued for them. Recovery ran as two chains of passes sharing one lock, and only the merge-group completion chain cancelled orphans. Run 51262452068, which skipped that step, held the lock from 06:07:00Z to 06:17:39Z while it waited for a runner. Run 51262477125, which would have cancelled orphans, was ready at 06:08:20Z, waited for the lock, then for a runner, and started at 06:23:36Z.

## Covered code

- `.github/workflows/merge-queue-reaper.yml`: the `concurrency` group each wakeup joins and the condition on the orphan step.
- `scripts/ci/merge-queue-reaper.mts`: which runs are orphans, the minimum age and the wait for a young orphan.
- `scripts/test/merge-queue-reaper.test.ts`: evaluates the workflow's expressions for each wakeup and requires the constants in `models/QueueRecovery.cfg` to match. The workflow from before the fix is its negative control.
- `scripts/test/merge-queue-reaper.property.test.ts`: runs the reaper over random queue states for the same three properties.

## Run

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-ci-queue-recovery
```

## Model

`QueueRecovery.tla` has runner slots shared by other jobs, merge-group runs and recovery passes. A request makes older runs of the same pull request dead. An entry can also leave without a replacement. Each wakeup joins the chain its concurrency group names. A chain keeps one active pass and only the newest waiting wakeup. All chains share one lock. A pass reads the queue when it gets a slot and cancels when it ends.

Bounds: two pull requests, three merge-group runs, two slots, 745,607 states. The negative controls use two runs and one slot.

## Fairness assumptions

- A job that holds a slot ends. `timeout-minutes` and GitHub's six-hour limit bound it.
- A recovery job waiting on `ubuntu-latest` gets a slot if slots keep coming free. GitHub does not serve jobs strictly oldest first, so the model does not assume an order.
- A pass waiting for the lock gets it if the lock keeps coming free.
- Runs grow old, and GitHub delivers `workflow_run` events.

Not assumed: that a merge-group run ever gets a runner, that another merge-group run completes, that other wakeups arrive, or that `schedule` ever fires.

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

## Limits

- `DeadRunsEnd` says eventually, not how soon. A pass still needs a hosted runner, so a dead run can take a slot before the pass does.
- When an entry leaves and no Fabric run is requested or completes afterwards, nothing wakes recovery but the schedule, which GitHub often drops. The property excludes that case.
- A run is one unit of work in the model, not a set of jobs. GitHub API failures and stale answers are not modelled.
- The model is bounded. It is not a proof for every number of runs and slots.

## Keep in sync

When the workflow's groups or conditions change, the script test names the constant that differs. Update `models/QueueRecovery.cfg` to the new value and run the check again. If the model then fails, the change is wrong.
