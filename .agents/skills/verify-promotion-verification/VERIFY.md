---
name: verify-promotion-verification
description: Check the promotion saga's fail-closed verification and qualification path.
---

# Release promotion verification

**Property:** A promotion may qualify a release only after verification passes. A request using an existing promotion or rollback key must match the recorded binding before it is acknowledged or advanced. A rollback attempt may start an effect only with its own matching durable execution claim and the request captured before authorization. Promotions, compensations, rollbacks and preview teardowns start an effect on a Camp only while they hold that Camp's execution claim.

**Why:** An inconclusive or failed verification must not make a release eligible for later environments, and a different request must not be mistaken for an earlier operation.

**Result at sync commit `b86a41414eaa9c5888558777b541c8d916e2fa77`:** PASS for the bounded models, symbolic abstractions and generated real-code cases described below.

## Covered code

- `packages/internal/cd/core/src/promotion/service.ts` and `packages/internal/cd/core/src/promotion/camp-execution.ts`
- `packages/internal/cd/core/src/rollout/orchestrator.ts` and `packages/internal/cd/core/src/verification/engine.ts`
- `packages/internal/cd/core/data-models/verification.cue`
- `packages/internal/cd/core/src/promotion/state.ts` and `packages/internal/cd/core/src/promotion/journal.ts`
- `packages/internal/cd/core/data-models/promotion.cue`
- `scripts/lib/release-retry.mts` and `scripts/test/release-retry.test.ts`
- `packages/internal/cd/core/test/promotion/promotion.test.ts`
- `packages/internal/cd/core/test/promotion/verification.property.test.ts`
- `packages/internal/cd/core/test/promotion/request-binding.property.test.ts` and `request-binding-sqlite.test.ts`
- `packages/internal/cd/core/test/promotion/rollback-execution.test.ts`, `camp-execution-sqlite.test.ts` and `fleet-policy.test.ts`

## Run

From the repository root:

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-promotion-verification
node .agents/skills/verify-promotion-verification/mutations/full.mts
node .agents/skills/verify-promotion-verification/mutations/camp-execution.mts
```

The first command runs focused real-code Vitest scenarios, fast-check generated cases, the pinned TLA+ checker, two Z3 4.15.4 abstractions, and weakened-model checks. The other two check twelve broken scratch implementations between them, each through the skill without its models, and then run the whole skill on the restored code. It needs Node with the repo's TypeScript loader (`scripts/lib/ts-loader.mts`), Vitest and fast-check, `curl`, and `sha256sum`. Set `HOBO_Z3` to a Z3 4.15.4 binary or let the runner use the mise-pinned `z3`.

With `PSTACK_DIR` set to the pstack checkout, regenerate the rollback execution projection with `/statechart`:

```sh
"$PSTACK_DIR/skills/statechart/scripts/statechart" .agents/skills/verify-promotion-verification/models/RollbackExecutionFence.tla --config .agents/skills/verify-promotion-verification/models/RollbackExecutionFence.cfg --view .agents/skills/verify-promotion-verification/models/rollback-fence-view.mts --out /tmp/hobo-rollback-execution-chart
```

## Scope and evidence

The model has one promotion and one target, abstracting gate, approval, rollout, verification, qualification, and compensation. Pending verification stutters; FAIL and INCONCLUSIVE share the failure path. The real-code checks cover a multi-provider success and an inconclusive result that must not qualify and must restore the predecessor. The generated property uses seed 614443 and 100 cases with 1–4 Camps and varying PASS, FAIL and INCONCLUSIVE results; it records qualification requests before the build test double can reject a bad one, checks success when all pass, and checks compensation to prior builds when any fails. The Promotion model does not prove retries (see `ReleaseRetry` for release reconcile retries), journal recovery, group fan-out, provider behavior, or that compensation always succeeds. Disabling the pass-only verdict guard in a scratch copy makes both the direct and generated real-code checks fail.

A Z3 induction proves that an abstract atomic, stable single-key claim preserves matching acknowledgements for any number of requests. It assumes collision-free identities and atomic journal operations and is not a TypeScript refinement or external-effect proof. Setting `PROMOTION_PROOF_MUTATION=omit-binding-check` produces a counterexample.

PromotionBinding checks 28 states and 70 steps for two different requests racing for one key. It requires an acknowledged or advanced request to match the journal, and a rejected request to differ. Promotion fingerprints preserve target order because it controls saga execution order. It assumes atomic empty-stream claim, durable envelope metadata, and collision-free fingerprints. The chart projects four states and three arrows and hides 59 same-label steps. The model abstracts authorization, input normalization, provider effects, result append, and multiple workers retrying the same identity; it is not an exactly-once proof.

Actual-code properties use seeds 614453 and 614454 for 100 generated sequential and concurrent request cases each, plus focused target-order, preview and rollback races and injected journal failures. A SQLite integration closes and reopens the event store before exercising promotion and rollback retries. The executable mutation harness weakens the verification guard, post-append promotion binding, rollback binding, current-Set guard, and target-order binding; every focused real-code check produces a counterexample and the restored implementation passes. Four TLA+ mutations violate `QualificationRequiresPass`, `NoFalseAcknowledgement`, `NoFalseRejection`, or `NoSecondSetChange`. The proof mutation omits the identity guard and produces a Z3 counterexample. Historical promotion records are compared using available fields and can refuse ambiguous retries; historical rollbacks without a binding are refused. RollbackRetry checks five states for an atomic Set-changing rollback effect and a changed-current-Set guard. An injected result-append failure reproduces the actual retry hazard and the fixed code refuses to repeat it after the Set changes. Another fixture changes the Set between the initial check and rollback preparation; the service refuses rather than undoing that newer Set. The desired-state port must still enforce the Delta base atomically through apply. Effects completed before a failed result append, Rail effects included, still require reconciliation.

`RollbackExecutionFence` checks 176 states and 452 steps for two attempts on one rollback key, an unfinished legacy claim, lost or forged responses, a durable current-protocol token and a retry that takes over an attempt. Only a rollback that names its Set can be taken over, and only while the Set it started from is current. It checks that at most one modeled attempt of a relative rollback starts an effect, that a named rollback changes the Set at most once, that an effect has the matching stored and returned token, and that unfinished legacy claims do not authorize effects. The six-state projection has six arrows and hides 396 same-label steps, including competing and forged responses. Mutations of the atomic unique-claim assumption and the stored-token, returned-token, legacy, named-rollback and base-revision guards each yield a counterexample. `RollbackRequestSnapshot` checks five states for a caller changing input after authorization; disabling the snapshot yields a counterexample. These are finite models, not proofs that the TypeScript implementation refines them.

The execution-owner Z3 proof checks abstract token equality for arbitrary strings: distinct attempt tokens, one immutable stored token, and matching response and protocol guards imply that two attempts cannot both start. Dropping each required assumption or guard yields a counterexample. It assumes the journal's atomic uniqueness and truthful stored observations; it does not prove the journal, providers, cross-key coordination, result recovery or liveness. Real tests cover overlapping Rail attempts, two SQLite connections, reopening after result loss, forged or changed returned claims, legacy claims, and generated pre-commit or lost-acknowledgement failures using seed 614603 and 30 cases. A successful observation can become stale if the trusted store violates its append-only claim contract. All workers must honor the new protocol. A claim may remain unresolved even when no effect occurred, so operators must reconcile before new work. `CampExecutionClaim` covers concurrent promotion attempts and different rollback keys on one Camp.

`CampExecutionClaim` checks 3,154,514 states and 17,004,586 steps for one Camp with
two drivers of one promotion, two rollbacks to the predecessor, one rollback
that names a reviewed Set, and one successor: a newer promotion or the teardown
of the same preview. Workers may crash, stall past the lease, lose the
result or release unchanged. It checks that two operations with unlapsed claims
never run effects together, that an effect starts only under the current claim,
that no relative rollback starts while an earlier one has an unrecorded result,
that a newer promotion never replaces an interrupted one that applied its Delta,
that an interrupted promotion can be claimed again by its driver and, if it
applied nothing, by the newer promotion, and that the teardown can claim its
preview's Camp after any interrupted operation. Dropping the claim,
the fence, the in-doubt rule or the applied check each yields a counterexample.
The model makes the fence and the start of an effect one step, does not model
Deltas left open or the list of interrupted operations a claim took over, assumes truthful atomic stream
appends, and does not prove liveness or refinement by the TypeScript.

The crash rule follows from the ports. Every promotion effect is idempotent for
its promotion, guarded by a revision, or repeated with a stable key, so the
next tick resumes an interrupted promotion. A rollback to the predecessor is
relative: repeating a completed one returns to the bad Set. After an
interrupted rollback, the Camp therefore admits only a rollback that names
`toSetId` or `expectedCurrentSetId`. A rollback that named `toSetId` may also
continue with its own key while the Camp is still in doubt about it and the Set
it started from is current. Each attempt opens its own Delta on the same base
and rejects the one left open, so desired state accepts one. A promotion interrupted
between applying its Delta and recording the step is recognised from the Delta's recorded decision. A
newer promotion may take over only when no decision names a Set. A Rail
promotion has no Delta; the Camp's current binding shows whether it was applied.
Only its own driver or a reviewed rollback takes over. The rollback restores the
binding and records that promotion as stopped before it changes a Set. A teardown may follow any interruption on its preview, because
it removes the Camp's Set whatever landed; if the gate refuses it, the doubt
stays. The lease clock only permits a takeover;
each effect and journal append first re-reads the claim stream, and renewal is
a compare-and-set.

`camp-execution-sqlite.test.ts` runs two SQLite connections against concurrent
ticks, two rollback keys on a Set Camp and a Rail Camp, a rollback during a
promotion, takeover of a stalled drive, and a lost rollback result. It also stops
a worker after it opens or applies a Delta and checks the teardown, the newer
promotion, the resumed promotion, the reviewed rollback and the same rollback
sent again. It checks that a promotion stopped behind a stopped rollback never
runs again, and that a newer decision or a dropped Delta is respected. It stops a Rail promotion after its binding, refuses the restore of that binding, and fails each
rollback effect. It injects claim
renewal, append and release failures and counts the claims of a held migration. These gaps remain:

- The claim is checked before an effect starts and the ports take no fence
  token. A call already in flight, or a process paused between the check and the
  call, can still land after a takeover. Desired-state writes then fail on their
  revision, but `CampPolicy.bind` re-reads its stream and can overwrite a newer
  binding, and a stalled rollout command can still reach its provider. The same
  window exists between the check and an append to the promotion stream, which
  has its own revision.
- Two verification runs can exist if a drive is taken over while starting one.
- Hooks run at least once, with a stable idempotency key.
- `RolloutOrchestrator.tick` and the posture service write to a Camp outside
  this claim. Only the desired-state revision guards them.
- Repeated approval notifications for a recorded request are not claimed.
- All workers must run this protocol; an older worker ignores the claim.

`ReleaseRetry` covers a release drive whose Camp can refuse a reconcile. The
orchestrator rolls back when it first sees a BLOCKED observation, so the drive
must settle the rollout only after the retries are spent. It checks that a
rollback after a retryable refusal has used all five passes, that a permanent
refusal is never reconciled again, and that a rollback keeps the refusal that
caused it. Rolling back while a retry is left, or retrying a permanent
refusal, each yields a counterexample. The model abstracts providers, the
drive's own pass and wall limits, and timing.
`scripts/test/release-retry.test.ts` runs the production pass and budget for
every number of refusals. `scripts/test/release-build-realize.test.ts` runs
them with the real orchestrator and the offline registry.

`PromotionVerificationReuse` checks reuse for a completed all-at-once
rollout. The rollout, promotion, Camp, builds, applied Set and policy must
match. The Set must still be current and observed as converged, the result
must be a fresh PASS, and the promotion must have no AFTER_CONVERGED hooks.
Ineligible evidence takes the fresh verification path. TLC checks six
mutations that weaken these requirements. The model treats the observation
as a snapshot and does not model provider changes between observation and
qualification. The real-code regressions cover restart, old journal records,
deployment and policy changes, hooks, and expiry. The offline Pages release
checks that each channel qualifies with its own successful verification.

## Keep in sync

Before trusting a result, inspect changes to the covered files since the sync commit, including uncommitted changes. Update models and code checks for intentional behavior changes and replay counterexamples against real code. Run all twelve broken scratch variants and the restored skill before advancing the sync commit. Use `/maintain-formal-verification-skill` for the update.
