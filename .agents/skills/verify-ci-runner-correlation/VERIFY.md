---
name: verify-ci-runner-correlation
description: Check GitHub runner-job correlation and teardown decisions when changing CI runner custody or job selection.
---

# CI runner correlation

**Property:** Given the jobs returned across the scanned GitHub runs, correlation prefers confirmed executing work and retains the runner for executing or unknown statuses. Fail-closed mode retains the runner when a scan or served-job lookup fails or a bounded listing is incomplete. Incomplete or unknown observations cannot transfer custody, conflicting positive runner IDs do not match, and invalid queued-grace timing retains the runner.

**Why:** A runner can serve a different job after its reserved job finishes. Selecting only the old reservation can terminate the runner while the other job is still running.

**Result at sync commit `514f8e75d2ebcd3ac050e0eee90ef7ae5aeb6a2e`:** PASS for the generated implementation properties, focused teardown tests, bounded TLC models, and Z3 induction below.

## Covered code

- `packages/internal/providers/ci/gh-actions/src/jit-runner-correlation.ts`: `correlateRunnerOnRun`, `resolveRunnerAssignedJob`, and `assignmentBlocksRunnerTeardown`.
- `packages/internal/providers/ci/gh-actions/src/github.ts`: bounded, validated run and job pagination.
- `packages/internal/providers/ci/gh-actions/src/runner-lease-adoption.ts`: custody transfer and reserved-job withdrawal.
- `packages/internal/providers/ci/gh-actions/test/runner-correlation-priority.test.ts`: real-code tests and generated matching job lists.
- `packages/internal/providers/ci/gh-actions/test/runner-cross-run-safety.test.ts`: real-code cross-run, incomplete lookup, grace-period, and force-stop cases.
- `packages/internal/providers/ci/gh-actions/test/runner-pagination-safety.test.ts`: later pages, scan limits, duplicate or invalid pages, and partial results.
- `packages/internal/providers/ci/gh-actions/test/runner-unknown-status-safety.test.ts`: unfamiliar statuses, priority, partial observations, and custody decisions.
- `packages/internal/providers/ci/gh-actions/test/runner-identity-safety.test.ts`: ID precedence, name fallback, and custody on conflicting IDs.
- `packages/internal/providers/ci/gh-actions/test/runner-queued-clock-safety.test.ts`: scanned and direct queued observations, invalid timing, and grace boundaries.

## Run

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-ci-runner-correlation
```

The command runs tla-next and Z3 4.15.4. The focused TypeScript tests with fast-check are package tests, and workspace-tests runs them. It requires installed workspace dependencies and Node. Set `HOBO_Z3` to a Z3 4.15.4 binary or let the runner use the mise-pinned `z3`. Models are checked by tla-next through `scripts/lib/model-check.mts`, with no JVM. Use `/statechart` with the `models/*-view.mts` projections to inspect results and regenerate the charts.

## Scope and evidence

The original counterexample has two matching jobs on the same run: the reserved job is completed and another is in progress. The old selection returns the completed job, which does not block teardown. Another counterexample has a queued reserved job past its grace period and an executing sibling. The implementation now prioritizes executing matches over queued and terminal matches, with the reserved job preferred only within the chosen priority tier. Across runs, it continues past a queued match to look for executing work. A failed later scan marks an observed queued match incomplete; fail-closed teardown retains the runner. A failed scan cannot be overridden by a completed served-job lookup in fail-closed mode. The tests exercise the lookup-to-teardown path, 500 generated same-run lists with seed 614467, and 100 generated cross-run cases with seed 614468. The package suite passed 1,895 tests, with 10 skipped.

TLC explores 22 states for two matched jobs whose status is executing, queued, or finished. It checks that an executing job is selected and that teardown does not occur while one is executing. The statechart projection hides 13 same-state transitions. Replacing the selection with reserved-first or queued-first produces counterexamples. In a scratch copy, restoring the prior implementation makes the focused tests fail.

RunnerCrossRun explores 96 states for a queued or absent preferred match, an executing or absent later match, complete or failed lookups, grace, and fail-closed or force-stop mode. It checks that observed executing work blocks teardown, incomplete lookups block in fail-closed mode, and a recent queued match blocks in either mode. Its projection hides 48 same-state transitions. Mutations that return the first queued match, allow an incomplete strict lookup, or ignore queued grace violate the respective invariants; real-code mutations of early return and both failure guards fail their tests. The model abstracts direct served-job lookup as a possible failure and does not represent every GitHub response or retry schedule.

RunnerPagination explores 170 states with up to three abstract jobs and a scan limit of one or two. It checks that a listing is marked complete only after exhaustion, observed executing work blocks teardown, and a strict scan that stops before an executing job retains the runner. Its projection hides 90 same-state transitions. Model mutations that falsely declare completion, permit strict teardown after truncation, ignore observed execution, or fail to record an observed job violate invariants. Real-code tests include 100 generated job positions beyond page one with seed 614469. Mutating the code to stop after one page, treat a run limit as complete, ignore an incomplete scan, accept duplicate job pages, accept a job from another run, or accept an oversized run page makes the tests fail.

RunnerUnknownStatus explores 300 states for two abstract observations in strict or force-stop mode, with queued grace already expired. Each observation is executing, unknown, queued, completed, or absent. It checks execution priority, retention on unknown status, and that unknown or incomplete results cannot authorize custody transfer. Its projection hides 150 same-state transitions. A transfer represents permission to attempt the store update; the model does not represent the update's outcome. Five model mutations independently break those invariants. Real-code tests cover direct lookup, scanning, and adoption, including 100 generated unfamiliar status strings with seed 614470. Six implementation mutations that ignore unknown work, permit teardown, drop partial evidence, or transfer custody on incomplete or unknown evidence fail those tests.

RunnerIdentity explores 36 states with two bounded IDs and a boolean for a nonempty name match. Conflicting positive IDs cannot match or permit a custody transfer; equal positive IDs match regardless of names; if either ID is unavailable the name decides. The projection hides 18 same-state transitions. Model mutations that let a name override conflicting or equal IDs, or remove the fallback, violate invariants. Four real-code mutations fail tests, including an end-to-end case that previously transferred custody and withdrew a reservation for a same-named runner with a different ID. The generated checks use 100 unequal positive-ID pairs with seed 614471. The model abstracts the identity observation and permission to transfer; it does not model the store transaction.

RunnerQueuedClock explores 12 states for a queued assignment observed through a scan or direct job lookup, with invalid, recent, or expired timing. Invalid and recent timing retains the runner; expired timing permits teardown. The projection hides six same-state transitions. Three model mutations violate these properties. Implementation tests cover nonfinite timestamps, invalid grace values, elapsed-time overflow, both teardown modes, and the exact grace boundary, plus 200 generated finite cases with seed 614472. Five broken implementation variants fail the tests. Removing only the current-time finiteness check does not fail the numeric tests because the elapsed-time check also rejects those values; the mutant that removes both checks fails.

Z3 proves a priority-selection induction over an unbounded integer-indexed list: after considering another rank, the best rank dominates the entire matched prefix. `CI_CORRELATION_PROOF_MUTATION=ignore-next` produces a counterexample. This mathematical abstraction does not prove TypeScript refinement.

The rule covers only jobs actually returned by the bounded scan. The job scan allows at most 100 pages; the run scan allows at most three pages and defaults to 25 runs. Reaching a limit without confirming exhaustion retains the runner in fail-closed mode. Duplicate or malformed pages are rejected, but the model assumes a stable ordered listing: GitHub can change results between requests and an omission need not produce a duplicate. A stale status or a same-named foreign runner when an ID is unavailable can still make the observation incomplete or ambiguous. Force-stop retains observed executing or unknown statuses, but deliberately allows teardown when work cannot be confirmed and the queued grace period has expired. The models and Z3 induction do not prove TypeScript refinement or live GitHub/provider behavior. Strict fleet start authorization still lacks its production GitHub lookup and hook endpoint.

## Bounded claim and completion checks

`RelayClaim` checks 87 reachable states with two potential owners and one offered
check job. A valid matching result can succeed. Invalid, throwing and timed-out
handlers submit failure. The model checks one submission by the owner, eventual
local release and no release before submission. It assumes an atomic GitHub
assignment, advancing timers and weak fairness of enabled steps. Release means
the local attempt ended. An unconfirmed submission does not establish GitHub
completion. Disabling submission at the deadline leaves a stuttering check
and violates `EventuallyReleased`. See `test/relay-answer.test.ts` for the
simulator cases, including a lost response and a requeued job.

`BridgePin` checks 66 reachable states for Jog, Blacksmith and custom hosts,
including missing and incompatible offers and two competing claimants. It
assumes an atomic lease transition and an eventual observation or timeout.
It checks provider selection, a single claim and settlement only after observed
shutdown and cleanup. Accepting any available host violates `Pinned`.
Uncertain evidence keeps the hold for reconciliation. This is a decision about
a lease, never proof of a successful workflow. See `test/hosted-relay.test.ts`,
`test/relay-cache-store-contract.test.ts` and the SQLite Jog acceptance lane.

`BridgeAssignment` checks 198 reachable states for a single pre-job hook,
including a job assigned to another runner, lost authority and ten pending
reads. It assumes accurate GitHub records, a trusted single-job host and
weak fairness of the check or timeout. A failed decision exits before any
step runs. Removing the owner check violates `OnlyAssigned`. Resetting the
attempt counter before timeout violates `BoundedDecision`. The shell tests
exercise refusal, reuse and skipped hooks. The relay HTTP tests cover missing,
late and mismatched records. The local acceptance lane executes the hook
before act. These checks cannot force GitHub to invoke the hook.

`BridgeRecovery` checks 37 reachable states for a deadline before dispatch,
a deadline after claim, stale-intent recovery and late or lost JIT replies.
It assumes an atomic store, weak fairness, a returned reply or timeout and
a bounded host observation and removal decision. A known runner needs
confirmed removal and a stopped host before settlement. A lost reply with
unknown identity retains the hold. Resolving that hold requires a later
reconciliation outside this bounded attempt. Dropping the returned runner
ID violates `NoOrphan`. Allowing another claimant on the same bound host
violates `AtMostOnce`. The tests use the durable store in
`hosted-relay.test.ts` and `budget-routing-hardening.test.ts`. The CLI's
consumer Pacts test a separate read-only receipt for a completed job.
Neither the model nor a local Pact replay guarantees live delivery.

`RepositoryAdmission` checks 172 states over two repositories, three access
outcomes, three capacity outcomes, freshness at selection, a bounded probe,
and revocation before dispatch or claim. It assumes an atomic claim, weak
fairness, correct observations and advancing deadlines. Removing repository
equality from `Eligible` violates `NoCrossRepo`. A terminal fallback or uncertain
result means a local decision. See `runner-order-access.test.ts`,
`runner-order-machine-spec.test.ts` and `hosted-relay.test.ts` for implementation
checks. These models do not prove implementation refinement, service availability,
provider billing or eventual merge under arbitrary failures.

The `MachineDiscovery` model explores 1,280 states over three hosts with all
eligibility subsets and fit, mismatch or timeout outcomes. It checks the
first sweep of a stable candidate list. If successive routing decisions occur,
the cache persists, and each probe completes or times out, a qualifying
host is discovered within the size of the eligible set or all probes finish.
No host can be probed twice while an unseen candidate remains. Changing
`Start` to select from all allowed hosts violates `Scoped`. The model
excludes eviction, changing access and process restart. The multi-host tests
in `runner-order-machine-spec.test.ts` and `hosted-relay.test.ts` cover
cooldown, unavailable targets and reuse.

Z3 checks manifest precedence for arbitrary nonnegative declaration IDs
where zero means absent. For the selected path the compiled order must
choose a workflow job, workflow default, global job or repository default
in decreasing priority. A foreign workflow must have no effect. Ignoring
the path or inheriting a global job over a workflow default produces a
counterexample. `runner-order-config.test.ts` checks all 32 presence and
path combinations against the TypeScript implementation. The proof assumes
valid, resolved declarations. GitHub still chooses among jobs waiting on
a common label.

## Keep in sync

Review changes to the covered code since the sync commit. Replay counterexamples against the real code, update the tests and model for intentional behavior changes, run deliberate broken variants, regenerate the chart, and advance the sync commit only after confirming correspondence. Use `/maintain-formal-verification-skill`.
