# `@hobo/cd-core/promotion` — promotion saga, gate, previews, Trails

Work package WP6
(C9, D2, D11, D12, I7, I13, I16; fleet and policy D20–D25).
`createPromotionService` implements the frozen `PromotionService &
PreviewEnvironments` ports (`src/ports.ts`). Promote means: carry the same
build, re-run Matching per target Camp, and apply the result as a Delta
through the gate. Bytes never change (I1); infrastructure may, and the
difference against the source Camp is the Delta's `infrastructure_diff`.

## The saga

One saga per promotion, defined with `@hobo/data-events` `defineSaga`, journaled on
`cd-promotion-<id>`. The forward path advances every target Camp as far as the
journal and the ports allow; the compensation path runs ON_FAILURE hooks and
rolls the environment group back. `tick` resumes any promotion from its
journal, so a crash anywhere resumes by re-reading facts.

`driverOnly: true` marks a promotion whose finalization belongs to one driver.
The journal stores the `hobo.cd/driver-only:` prefix without changing the
promotion id. Its initial request and generic ticks leave it pending;
`tick(ctx, { promotionId, allowDriverOnly: true })` advances only the owning
promotion, so a generic `tick` cannot bypass `AFTER_QUALIFIED` finalization.
Reusing the key with a different `driverOnly` value fails idempotency reuse.
A driver-only request replaces an older promotion only after its driver starts
it, so a request that a stopped host records late cannot displace a newer plan.
If the driver stops for good after applying, a newer driver-only promotion on
that Camp waits for the old rollout to end, then supersedes it. An ordinary
promotion keeps waiting.

| # | Step (per Camp) | Port | Recorded as |
|---|---|---|---|
| 1 | authorize (`promote`, `rail.promote`, `preview.create`) | `CdAuthorizer` | refusal, or `proposal=true` for proposal-only principals |
| 2 | refuse yanked/retired builds (I13; checked again every step) | `BuildLedger.isUsable` | refusal / `env.PromoteRejected` |
| 3 | lineage (I16) unless an unexpired `build.Bypassed` covers the target | `PipelineController.available` | `lineage-unsatisfied` / `shadow-required` |
| 3a | placed nodes (D21): the governed Camps are the recorded `placement.Decided` Camps (the fan-out's decision, else the node's latest), read through the optional `placed` dep (`placedCampsFrom`); targets outside them are refused, and an unresolvable decision fails closed, also for un-piped promotions | `PlacedCamps` | `promotion-target-outside-node` / `promotion-placement-unresolved` / `lineage-unsatisfied` |
| — | fan-out aggregate (D20) when `fanoutId` is set, before any Camp starts | `FanoutAggregateGate` | `fanout-budget-exceeded` |
| 4 | per-Camp queue: newest queued wins; a Camp past apply holds the queue | journal | `env.PromoteSuperseded` (older), open Delta rejected |
| 5–6 | resolve + open the Delta (`changes`, `infrastructure_diff`) | `SetResolver`, `DeltaLedger.open` | step `resolved` (Delta id) |
| 7 | gate: policy, compat, trust, residency, ownership conflicts, windows, shadow | `DeployGate` | step `gated` (`<effect> <decisionId>`), or `awaiting-window` |
| 8 | approval: proposals, `require-approval`, `approval_required` | `ApprovalPort`, `approve()` | steps `approval-requested`, `approved` |
| 9 | BEFORE_APPLY hooks | `HookRunner` | step `before-apply` |
| 10 | Trails `expand` when the build changes data shape | `TrailsMigrations` | step `expanded` (migration id) |
| 11 | apply: Set (sealed with the gate decision) or, for `RAIL`, `CampPolicy.bind` | `DeltaLedger.apply` / `CampPolicy` | step `applied` (Set id / binding) |
| 12 | progressive rollout (workloads only) | `RolloutOrchestrator` | steps `rollout-planned`, `rollout`, `converged` |
| 13 | AFTER_CONVERGED hooks | `HookRunner` | step `after-converged` |
| 14 | verify and require PASS (I5) | `VerificationEngine` or `RolloutOrchestrator` | step `verification` for a fresh run |
| 15 | `build.Qualified` → AFTER_QUALIFIED hooks → `env.Promoted` | `BuildLedger.qualify` | steps `qualified`, `after-qualified`; `env.Promoted` |
| 16 | Trails `contract` after `required_soak_ms` | `TrailsMigrations` | step `contract-started` (migration id) before it runs, then `contracted` |

A completed 100% all-at-once rollout can supply the PASS for step 14 when
its promotion, Camp, builds, applied Set and verification policy match.
The same Set must still be current and observed as converged, and the PASS
must be at most one verification window old. An AFTER_CONVERGED hook
requires a fresh run after the hook. Qualification records the evidence ID
in either case.

A port that throws is transient: nothing is decided, the step is retried on
the next tick, and `hobo.cd.promotion.step_error` counts it. A typed refusal
from a port fails the Camp. A failure before apply rejects; after apply it
fails and compensates (zero exposure through `RolloutOrchestrator.rollback`,
then a Delta to the predecessor Set through the same gate — D12, I7). In a
multi-Camp promotion (an environment group) every applied member is rolled
back and every other member is marked compensated. The failure is journaled
before compensation starts, and Camps are compensated one at a time. A Camp
that another operation holds is compensated on a later tick.

`abort` journals an operator's reason as that same failure, so an aborted
promotion is compensated like a failed one, also when the host stops halfway. It
needs the `promotion.abort` grant, never runs for a proposal-only caller, and a
repeat returns the recorded outcome. The reason is appended to the promotion's
stream without claiming a Camp, so a queued promotion or one that another worker
is driving can be aborted. A drive reads the journal again before each effect and
stops when it finds the abort. The returned record stays in flight until every
Camp is restored; a later tick finishes the rest, for a driver-only promotion
too. A Camp whose database already contracted keeps its Set and reports
`rollback-past-contract`. One whose `contract` started without a known result
follows [An uncertain contract](#an-uncertain-contract).

An abort starts no further hook. A task that is already running is asked until it
gives a result, then undone like any other finished task. For a Camp whose
database already contracted, compensations are withheld.

### One operation per Camp

A promotion drive, a compensation, a rollback or a preview teardown claims the
Camp on its `cd-execution-<campId>` stream before its first effect. The claim
is a `saga.Started` fact appended at the stream head, renewed by
`saga.StepEmitted` and released by `saga.Completed`. Every effect and journal
append first checks that the claim is still current. A promotion that finds
the Camp claimed is left for a later tick; it is neither failed nor
compensated. A rollback is refused with `promotion-camp-held`, which is safe to
retry with the same idempotency key; a release canary retries it until its wait
budget ends. A drive that only waits writes nothing. If the claim store fails,
the operation fails with the store's error, not as a held Camp.

A stopped Trails migration is the one wait that needs a claim, because `run` may
change data. Trails either held the migration or could not run it, for example
because a database dropped its connection (`trails-migration-error`). Both leave
the promotion in progress. The service waits 10 s before it claims the Camp and
asks Trails again, then doubles the wait up to 640 s. An attempt that could not
run also counts as a step error in the metrics. A migration that failed and
restored its snapshot (`trails-migration-failed`) ends the promotion.
The wait is kept in memory,
so a restarted worker asks once more. A tick for one `promotionId` asks at once,
because its caller, such as a release canary, has its own deadline.

An `expand` that cannot succeed until someone changes the setup also ends the
promotion, as `trails-migration-refused` with the code of the cause:

| Code | Cause |
| --- | --- |
| `42501` | A missing permission |
| `28000`, `28P01` | The server rejected the role |
| `3D000` | The database does not exist |
| `55000` | The source does not run with `wal_level = logical` |
| A code of the data engine | It refuses the schema, plan, record or options |

Correct the cause, then promote again with a new idempotency key
(`hobo cd promote … --idempotency-key <k>`). Without one, the same request returns
the promotion that already ended. The migration resumes from its journal. Every
other error is retried, because it may pass by itself. To stop a promotion that keeps retrying, promote another build to
the Camp; it supersedes this one. A `contract` is always retried, because
authority may already have moved.

### An uncertain contract

The step `contract-started` is recorded before Trails runs a `contract`, so a
worker that stops before it records `contracted` leaves a trace. While only
`contract-started` is recorded, nothing assumes the outcome:
`TrailsMigrations.contractState` is asked first.

| Trails answers | Next drive | Abort and compensation | Rollback |
|---|---|---|---|
| `contracted` | Records `contracted`; does not run it again | Record it, keep the Set, report `rollback-past-contract` | The same |
| `in-progress` | Resumes the migration from its journal | Resume it, and keep the Set until it ends | Refused with `rollback-contract-uncertain` |
| `not-contracted` | Runs the `contract` | Restore the earlier Set | Restores the earlier Set |
| It cannot be read | Waits 10 s, doubling to 640 s, then asks again | Keep the Set and ask again in the same way | Refused with `rollback-contract-uncertain` |

While an abort or a compensation waits, the promotion stays in flight and its
record names `rollback-contract-uncertain` with the next step. A newer build can
still replace the Camp. The abort then asks once and settles on any answer,
because it has no Set left to restore; it undoes its tasks only when the
`contract` changed nothing. A Camp without `contract-started` never started a
`contract`, so it rolls back without asking Trails. A rollback that moves no Set,
because it undoes a Rail or names the current Set, does not ask either.

### Sets from before a contract

A Set is safe for a `contract` of its Camp when one of these holds. Any other Set
is from before the `contract`:

- Its own promotion ran the migration. Builds with the same data-migration label
  carry one migration.
- It was the current Set when `contracted` was recorded, or it was promoted later
  on a safe Set. While the result is unknown, only the current Set counts.
- A rollback or a compensation restored it from a safe Set. The journal names the
  Set it copied. Without that name, every earlier Set with the same build and plan
  must be safe.

`reviewRollback` answers with this rule for a Set without changing the Camp or
its journal, so a reviewed recovery is refused before it is approved. A rollback
passes the completed migrations that its target follows to `DeployGate` as
`followedContracts`. A gate that guards write authority can then tell a Set that
reads the new data shape from one that does not.

One rule covers every migration that ran on the Camp, whichever Set is current:

- A rollback, an abort and a group compensation never restore a Set from before a
  completed `contract`. The refusal names the promotion that ran it, the reason
  and the nearest Set that is safe.
- While the result is unknown, a rollback is refused, and an abort or a
  compensation waits as for its own `contract`. The step `contract-awaited` records
  what it waits for, and the promotion record shows it. A `contract` that Trails
  reports as `not-contracted` blocks nothing.
- An unfinished rollout keeps its traffic when the rest of the traffic goes to a
  Set from before the `contract`.
- A `contract` that is due does not start while the Camp is rolled back to a Set
  from before the promoted one, or while a later promotion on the Camp is
  unfinished. A retry that Trails reports as `not-contracted` waits too. Even
  after this Camp promotes, a failure on another Camp in the group can require
  restoring its predecessor. The contract can run once the promoted Set is
  restored or the later promotion finishes, including any group compensation.

### Claims and doubt

A claim whose lease lapsed, or whose rollback could not record its result,
leaves the Camp in doubt. So does a rollback effect that fails without a
result: zeroing the rollout, restoring the Rail binding or applying the Delta.
A rollback that fails before those leaves the Camp as it was. The interrupted
promotion resumes itself, because its effects can be repeated safely. An
interrupted rollback does not resume by itself, because repeating a rollback to
the predecessor can restore the bad Set. One that names `toSetId` can be sent
again with its own key: it continues while the Camp is still in doubt about it
and the Set has not changed since it started. Once another operation settles the
Camp, that key stays refused. Any other rollback must name `toSetId` or
`expectedCurrentSetId` to clear that doubt. A claim also lists every interrupted
operation it took over, so the rollback that finally settles the Camp stops all
of their promotions. A reviewed rollback also clears the doubt of an interrupted
promotion, as do:

- a newer promotion, if the interrupted one targets a Bindle and applied
  nothing on the Camp. The newer one supersedes it.
- any operation, once the interrupted promotion has nothing left to do on the
  Camp.

The teardown of an expired preview clears any doubt on its own Camp, because it
removes what the interrupted operation could have left. A teardown the gate
refuses leaves the doubt in place.

The next operation reads `DeltaLedger.decision`, or `CampPolicy.binding` for a
Rail, to learn whether an interrupted promotion applied its change, and records
the `applied` step if it did. A rollback that stops such a Rail promotion
restores its binding and records that promotion as stopped before it changes a
Set, so a refused restore changes nothing. The next operation also
rejects a Delta that an interrupted operation left open. It leaves open the
Delta of a promotion that is still waiting, and those opened by posture or by
the rollout orchestrator. An effect already in flight at a takeover can still land; the
[verification notes](../../../../../../.agents/skills/verify-promotion-verification/VERIFY.md)
list the remaining gaps.

### Rollback

`rollback({ campId })` zeroes exposure of any in-flight rollout, then opens a
`rollback` Delta to the predecessor Set (or `toSetId`; an empty one means that no
Set may be restored, so it stops after zeroing exposure), gates it (rollback is
allowed in windows unless a freeze forbids it), and applies it with origin
`SET_ORIGIN_ROLLBACK`; `env.PromoteRolledBack` records it on its own promotion
stream. It is refused when the target is
[from before a Trails `contract`](#sets-from-before-a-contract) that completed or
whose result is unknown, even when later builds replaced the Set that ran it.
For a Camp whose latest promotion was a Rail, rollback
calls `CampPolicy.restore` (the previous enforced digest). `promotionId` selects
the Rail promotion to undo instead of the latest promotion. A rollback that names
the Set the Camp already runs opens no Delta and changes nothing, but is still
recorded, so it clears a Camp in doubt.

### Previews

`createPreview` mints an ephemeral Camp `<source>--pv-<hash>` (planned and
gated with its source Camp's topology, labelled `hobo.cd/preview=true`),
records `env.Cloned` and promotes with intent `preview`. `expirePreviews`
applies a teardown Delta (intent `down`, `SET_ORIGIN_TEARDOWN`) through the
gate once the TTL passes and records `env.Expired`.

For a completed application release, pass a `ReleasePreviewHost` as
`previewHost` to `createPromotionService`. Use `releasePreviews.open(head, ctx)`
with the canonical
repository, pull request number, full revision and source Camp. The host
reviews the selected member and binds synthetic data, private or team access,
configuration, an approved domain and a finite TTL using
`previewConfigDigest`. Supply only owner-session references for secrets.
Forks cannot use them.

The service returns a URL after the provider proves that the revision is
ready. A newer ready revision retires its predecessor. An adopted
`existingId` stays under external ownership. Call
`releasePreviews.close(head, ctx)` for the exact revision on cancellation.
`expirePreviews` also runs the release sweep. Check
`releasePreviews.list()` for leases still closing, their outstanding
resource IDs, expiry and reserved budget. Keep authorization for the
reviewed `retire-preview` action available during cleanup.
`test/promotion/release-preview.test.ts` exercises races and restart
recovery using the provider boundary.

### Intents and subjects

`PromoteRequest.intent` selects the Delta intent and the Set origin: `promote`,
`config`, `topology`, `failover`, `depart`, `posture-remediate`, `up`,
`down`, `preview`, `drift-remediate`. Builds with subject `RAIL` writes the
binding (`INFORM` candidate or `ENFORCE`) through `CampPolicy.bind` instead of
a Set, and moves no traffic.

An `up` request may specify `deploymentMode`: `incremental` keeps previously
resolved resources omitted from the new declaration, while `complete` removes
them through the normal gate and reconciler. The request records the mode so
retries and restarts resolve the same desired state; an idempotency key cannot
be reused with another mode. Requests without a mode use the resolver's
default.

## Journal schema (`cd-promotion-<id>`)

| Event | Body |
|---|---|
| `env.PromoteRequested` | `PromotionRecord` (state `QUEUED`) |
| `saga.Started` | `@hobo/data-events` saga fact; `name` = `cd.promotion/<intent>` |
| `saga.StepEmitted` | `step` = `<campId>\|<step>`, `emittedType` = the step's handle |
| `env.Promoted` / `env.PromoteRejected` / `env.PromoteSuperseded` | `PromotionRecord` with `targetCampIds = [campId]` |
| `env.PromoteRolledBack` | `PromotionRecord` (state `ROLLED_BACK`) |
| `env.Cloned` / `env.Expired` | `PreviewEnvironmentRecord` |
| `saga.Compensated`, `saga.Completed` | `@hobo/data-events` saga facts |

Approval requests and decisions (from `approve()`, the A2H approver or the
webhook callback) are `saga.StepEmitted` facts on the same stream, scoped
`<campId>` or `<campId>/<stage>`. Ids are deterministic digests of the tenant
and idempotency key (`promo_`, `rollback_`, `preview_`), so a repeated command
returns the recorded promotion (I12). New promotion requests persist a
fingerprint in the `env.PromoteRequested` envelope metadata, binding the
build, targets, intent, deployment mode, pipeline, node, source Camp,
strategy, proposal flag, fan-out, and preview TTL. Target order is retained
because it is the saga's execution order. A different request is refused,
including when another writer wins the initial append. The store must preserve
event metadata and enforce atomic stream appends. Upgrade all
promotion workers before relying on this binding: older workers do not check
it. Historical records without the fingerprint are checked against their
available fields; a retry with an ambiguous inferred strategy or proposal may
be refused and needs a new key after the prior result is inspected. Preview
retries also compare their recorded inputs and return the persisted expiry.
The Camp's execution claim fences concurrent executions of the same request.
CUE constraints: [`data-models/promotion.cue`](../../data-models/promotion.cue).

The maintained verification skill runs implementation, TLA+ and induction
mutations. Every weakened guard must produce its expected counterexample before the baseline advances.

New rollbacks snapshot their inputs and claim a separate
`cd-rollback-claim-<rollback-id>` stream before effects. The claim binds the
Camp, reason, requested Set, and current Set; the result stores the request
fingerprint. Conflicting requests using the same key are refused. A second
durable claim binds a unique execution token to that request and Set. Only the
attempt that observes its own returned and stored token may start rollback
effects, including Rail restoration. An overlapping retry sees a conflict, or
returns the recorded result if it has finished. This requires an atomic,
durable event store that preserves claim metadata and unique tokens.

A claim whose result is unknown must be inspected and reconciled before new
work. A crash, lost acknowledgement, denied operation after the execution
claim, or result-append failure can leave such a claim even when no effect
occurred. The exception is a rollback that names `toSetId`: while the Camp is
in doubt about it and the Set it started from is still current, a retry with the
same key records its own execution token and continues. The retry opens a new
Delta on the same base and rejects the one left open, so the Set changes at most
once.

An unfinished legacy claim predating execution fencing is also refused;
completed historical results are returned only when their binding can be
matched. A changed current Set is refused for reconciliation. The rollback
rechecks its base before preparing a Delta, and the desired-state port must
atomically enforce that base through apply. The Camp's execution claim covers
different rollback keys and concurrent promotions. External provider behavior
and changes made outside this service require separate coordination.

## Parse, don't validate

Inputs cross one boundary each and become parsed derived types the saga
never re-checks:

- `PromoteRequest` → a `PromotionRecord` (`env.PromoteRequested`) only after
  authorization, the usable-builds check, lineage and the fan-out aggregate.
- Journal facts → `PromotionView` (`foldPromotion`): unreadable bodies and
  foreign saga scopes are skipped, never trusted; `parseStep` is the only
  reader of `<campId>|<step>`.
- Approval subjects → `ApprovalSubject` (`parseApprovalSubject`); a malformed
  subject is refused before any write.
- Ids are branded (`PromotionId`, `DeltaId`, `RolloutId`, `VerificationId`)
  and minted only by `ids.ts` or the owning port.
- Resolved sets → `sealResolved`: the pre-gate candidate becomes an applied
  set only with the gate decision that admitted it.

## Event architecture

- **Commands**: `promote`, `rollback`, `approve`, `abort`, `createPreview`,
  `expirePreviews`, `tick`. Each appends past-tense **events** to the
  **event store** (`DurableEventStore`) with stream-head CAS and an
  idempotency key, so a repeated command dedupes.
- **Actor**: one saga per promotion (`defineSaga`), single-writer per
  `cd-promotion-<id>` stream by CAS; one in-flight promotion per Camp is
  enforced by the per-Camp queue, one running operation by the Camp's
  execution claim, and the Camp's spec stream is written only
  through `DeltaLedger` (one writer per Camp, I4).
- **Projection / materialized view**: `foldPromotion` rebuilds each
  `PromotionView` from its stream; a catch-up index over `readAll` orders
  promotions for supersession and `list`. There is no separate **read store**
  and no **snapshot**: promotion streams are short (tens of facts), and the
  event store is the read store. A snapshot can be added behind `load`
  without changing a port.

## Adapters (`src/adapters/`)

| File | Implements | Notes |
|---|---|---|
| `planning.ts` | `SetResolver` | `@hobo/control-plane` `plan(declaration, config, registry)` — the `pureplan` path. Verifies the declaration digest equals the build's `declaration_hash` (fail closed). `down` = empty plan; `depart` keeps data ports (ORPHAN_DATA). `diffResolvedSets` is the rule `DeltaLedger.apply` checks. |
| `gatekeeper.ts` | `DeployGate`, `FanoutAggregateGate` | `evaluateGatekeeper` with the Camp's enforced Rail pack (binding, else Station Rail, else permissive default); can-deploy fails closed on unknown running versions; unverified provenance and stale trust evidence deny; residency over declared Yard regions; ownership conflicts (I22); windows passed through; candidate Rail evaluated in shadow and recorded through `ShadowRecorder` (D24). |
| `approval.ts` | `ApprovalPort` | A2H handoff (NotificationPort) decided by an authorized human; CloudEvents webhook approver with an HMAC-SHA256 signed callback; the decision records the authenticated caller principal, and the body's `approver` only as an `unverified-approver=` claim. Subjects `promotion:<id>/<scope>`. |
| `trails.ts` | `TrailsMigrations` | Bound to `@hobo/trails` `executeDataMigration` by composition; label `hobo.cd/data-migration`. |
| `hooks.ts` | `HookRunner`, `NotificationPort` | RUNBOOK → `RunbookExecutor` (`createRunbookExecutor` in `@hobo/cli`), SUITE → `VerifyPort`, ACTION tasks → `ActionExecutor`, NOTIFY → CloudEvents structured mode. NOTIFY is best-effort. Hook failures forward only codes declared by `HOOK_REASON` and the fail-closed unconfigured runbook/suite/action codes; unregistered codes are filtered. |

## Contracts and proofs

- PACT: [`test/promotion/promotion.pact.json`](../../test/promotion/promotion.pact.json)
  (pipelines, fan-out and operators → promotion; webhook approver; NOTIFY),
  verified by `promotion.pact.test.ts`.
- Protobuf: `PromotionRecord`, `PreviewEnvironmentRecord`, `ObligationRef`,
  `PromotionState` in `data-models/cd.proto` (frozen); CUE in
  `data-models/promotion.cue`, vetted against real bodies by `cue.test.ts`.
- Upcaster corpus: `PROMOTION_EVENT_CONTRACTS` pins the v1 bodies of every
  `env.*` event the saga appends;
  `test/promotion/fixtures/promotion-corpus-baseline.json` is append-only
  (`event-contracts.test.ts`).
- Promoted proofs: `can-deploy-compatibility-gate-contract` (`gate.test.ts`,
  "can-deploy (promoted proof)") and `champion-challenger-promotion-contract`
  (`promoted-proofs.test.ts`).

## Metrics (`TelemetrySink`)

| Metric | Kind | Attributes |
|---|---|---|
| `hobo.cd.promotion.requested` / `refused` | counter | intent, subject, proposal / reason |
| `hobo.cd.promotion.step` / `step_error` | counter | step, camp / error |
| `hobo.cd.promotion.contended` | counter | camp, state |
| `hobo.cd.promotion.promoted` / `failed` / `superseded` / `compensated` / `rolled_back` | counter | camp, reason |
| `hobo.cd.promotion.lead_time` | histogram (ms) | camp |
| `hobo.cd.preview.created` / `expired` | counter | source |
| `hobo.cd.gate.decided` / `shadow_diverged` | counter | camp, intent, effect, window |
| `hobo.cd.hook.run` | counter | kind, point, outcome |
| `hobo.cd.approval.requested` / `decided` | counter | approver, outcome |

A failing sink never fails a command.

## Runbook

| Symptom (reason code) | Meaning | Action |
|---|---|---|
| `promotion-placement-unresolved` | The node uses a `placement` and no recorded decision resolves its Camps (or no placement reader is composed). | Decide the placement for the node first; compose `placed: placedCampsFrom({ fanout, placement })`. |
| `lineage-unsatisfied` | The build is not available to the node (not qualified upstream or not soaked). | Promote it through the upstream node, wait for `required_soak_ms`, or record an expiring `build.Bypassed` hotfix for the Camp (`BuildLedger.approve`, governed `build.bypass`). |
| `shadow-required` | A Rail is promoted to ENFORCE without a qualified INFORM node upstream. | Bind it in INFORM first and let posture verification qualify it. |
| `promotion-superseded` | Newer builds were queued for the Camp before this one applied, or its driver stopped and a newer driver-only promotion replaced it. | Nothing; the newest proceeds. |
| `promotion-aborted` | An operator stopped the promotion; the reason names who and why. Every Camp it changed is restored, except one whose database already contracted (`rollback-past-contract`). | Fix the cause, then promote a build with a new idempotency key. |
| `promotion-not-in-flight` | An abort named a promotion that already finished. | Roll the Camp back with `hobo cd rollback --camp <camp> --reason <text>`. |
| State `AWAITING_WINDOW` (`window-closed`) | A freeze is active; nothing applies (I17). | Wait for the window, or record a governed `window.Overridden`. |
| State `AWAITING_APPROVAL` | A proposal, a `require-approval` gate effect, or `approval_required`. | Decide it with `hobo cd approve <promotion-id>` or `hobo cd reject <promotion-id> --reason <text>` (`hobo cd status` lists it; a human or granted principal), answer the A2H handoff, or the webhook approver's callback. Unanswered requests expire after 24 h. |
| `promotion-gate-denied` | The gate denied; the following reasons name the gate (`policy`, `contracts`, `residency`, `trust`, `posture`). | Fix each named cause; for `unknown-running-versions` rebuild the Camp's running-contract snapshot. |
| `ownership-conflict` | A posture rule contradicts a Set-owned value and the Delta keeps it. | Change the declaration of the named resource, or retire the rule. |
| `fanout-budget-exceeded` | The fan-out's Camp count or summed cost quotes exceed the Rail/entitlement/Station budget. | Narrow the placement or raise the budget; nothing started. |
| `promotion-action-unsupported` | No executor allows an ACTION task, or its compensation, for a target Camp. Nothing was written. | Compose an executor that allows the action, or remove the task from the hooks. |
| `task-failed` / `task-outcome-unknown` | A task used its attempts, or its deadline passed without a result. | Check the executor's record for the step key, fix the cause and promote again. |
| `task-compensation-failed` / `task-compensation-withheld` | A completed task was not undone. | Check the executor's record and undo the operation by hand if it is still needed. |
| `promotion-suite-unsupported` | The host cannot run a verification suite or SUITE hook that the node declares for a target Camp. Nothing was written. | Compose a runner that supports the suite, or remove it from the node. |
| `promotion-verification-failed` | Verification ended FAIL or INCONCLUSIVE; the Camp was rolled back. | Inspect the verification checks named in the promotion's reasons; promote a fixed build. |
| `rollback-past-contract` | The Set to restore is from before a Trails `contract` that completed on the Camp. The message names the promotion that ran it. | Roll back to the Set named in the remediation. To run the earlier build again, run the compensating Trails `expand` first, then promote it. |
| `rollback-contract-uncertain` | A Trails `contract` started on the Camp and either has not finished or its result cannot be read. The Camp keeps its Set, because the earlier one may expect the old data shape. | Finish or reverse the named migration, or restore access to its Trails journal, then roll back again. The rollback reads the result first. You can also roll back to the Set named in the remediation. |
| `rollback-no-predecessor` | The Camp has no earlier Set. | Exposure was zeroed; promote a known-good build or tear down with `hobo down`. |
| `promotion-trails-unavailable` | The build names a migration but no Trails sequencer is composed. | Compose `createTrailsMigrations` (WP18 does this in `hobo serve cd`). |
| `promotion-delta-refused` / `delta-overlap` | Another Delta is open for the Camp. | Find it with `DesiredStateReader`; a promotion that died mid-flight is resumed by `tick`. The next operation on the Camp rejects a Delta that an interrupted one abandoned. |
| `promotion-camp-held` | A promotion, rollback or preview teardown holds the Camp. | Retry the rollback with the same idempotency key once it finishes. A promotion waits for a later tick by itself, and an abort is recorded without waiting. |
| `promotion-journal-conflict` saying an operation was interrupted | A worker stopped or lost a result, so what it changed is unknown. | `tick` resumes an interrupted promotion once its claim lapses. It skips a driver-only promotion such as a release canary: rerun its driver, abort it with a reason, promote a newer build if it applied nothing, or roll back with `--to <set-id>`. For a reviewed release, the release view names the Set to use. If the interrupted rollback named `--to <set-id>`, no later operation settled on the Camp and its current Set has not changed, run it again with the same idempotency key. After an interrupted rollback, inspect the Camp's current Set, then run `hobo cd rollback` with a new idempotency key and `--to <set-id>` naming the Set you want. `hobo cd fanout rollback <id>` does this for a fan-out. An expired preview is torn down without it. |
| `hobo.cd.promotion.contended` rising | Drivers keep finding a Camp claimed (`held`), interrupted (`in-doubt`) or taken over (`lost`). | For `in-doubt`, find the interrupted rollback on the Camp and reconcile it as above. |
| `hobo.cd.promotion.step_error` rising | A port is throwing (transient). | Check the named dependency (orchestrator, verification, approval endpoint); promotions resume on recovery. |
| `approval-signature-invalid` (401 on the callback) | The callback token was not signed with the configured secret. | Check the approver uses the token it received; rotate the secret ref if leaked (old tokens then fail closed). |
| `preview-teardown-refused` | The gate refused a preview's teardown. | Fix the gate causes; `expirePreviews` retries each sweep. |

The [promotion verification skill](../../../../../../.agents/skills/verify-promotion-verification/)
checks these request bindings alongside verification and qualification. This
projection of the request-binding model is not a production trace. TLC
explored 28 states and 70 steps; 59 same-label steps are hidden.

```mermaid
stateDiagram-v2
  [*] --> WaitingForClaim
  WaitingForClaim --> RequestRecorded: claim or observe journal
  RequestRecorded --> MatchingRequest: check recorded identity
  RequestRecorded --> DifferentRequestRefused: check recorded identity
```

The rollback-retry model assumes the effect changes the current Set and the
check and effect are atomic. TLC explored five states and nine steps; five
same-label steps are hidden. The separate execution claim covers overlapping
attempts using one rollback key; the model below does not represent that claim.

```mermaid
stateDiagram-v2
  [*] --> NotClaimed
  NotClaimed --> Claimed: record original Set
  Claimed --> Reconcile: another change advances the Set
  Claimed --> ResultUncertain: apply rollback
  ResultUncertain --> ResultRecorded: record result
```

The execution-claim model considers two attempts using one rollback key,
including a lost or mismatched acknowledgement and an unfinished legacy
claim. Its atomic journal and distinct token assumptions are described in the
verification skill. TLC explored 74 states and 184 steps; this projection hides
158 same-label steps, including competing and forged responses.

```mermaid
stateDiagram-v2
  s0: Waiting for execution claim
  s1: Legacy claim requires reconciliation
  s2: Claim response lost and needs reconciliation
  s3: Claim response mismatched
  s4: Execution token recorded
  s5: Rollback effect started
  [*] --> s0
  [*] --> s1
  s0 --> s2: claim response lost
  s0 --> s3: mismatched response
  s0 --> s4: claim token
  s4 --> s5: start rollback effect
```

### Restarting between promotion hooks

The composed runner records a successful hook as a step on the promotion
stream before starting the next one. Each receipt is scoped to the tenant,
promotion, Camp, builds, point, position and hook definition. A new runner
skips recorded steps without persisting their arguments or responses.

A host can receive the same call again if it completes an external operation
and the process stops before the journal write. Runbooks and notifications
receive an idempotencyKey in their arguments or body. Suite runners receive
it with the input. Use that key to deduplicate the external operation. Failed
steps have no success receipt. The normal failure and compensation policies
still apply and notification delivery remains best effort.

### Reusable tasks

A pipeline can declare `tasks` and a hook can name one with `task` and typed
`inputs` in place of `kind` and `ref`. A task runs a RUNBOOK, a SUITE or an
ACTION. An ACTION is a named operation of the composed `ActionExecutor`; the
engine never evaluates a script. `#TaskDefinitionRecord` in
`data-models/pipelines.cue` holds the limits: 1 to 10 attempts, a retry delay
and a required wait deadline. Only an ACTION takes inputs. ON_FAILURE hooks
cannot name a task. A runbook runs again if the host stops before its result is
recorded, so write runbooks that can be repeated, or use an ACTION.

The runner writes a `TaskStepRecord` to the promotion stream before it calls
the executor. It pins the call, its inputs, the compensation, the attempt and
the deadline, so a restart or a pipeline edit changes none of them.

| State | Meaning | Next |
|---|---|---|
| STARTED | The attempt was, or is about to be, sent. | The same attempt is sent again with the same key until the executor gives a result. |
| RETRYING | The executor reported a definite failure and attempts and time remain. | The next attempt starts at `retry_at`. |
| SUCCEEDED | The executor reported success. | The next hook. |
| FAILED | The last attempt failed, or no time remains to retry. | The promotion fails. |
| UNKNOWN | The deadline passed without a result. An ACTION is asked once more first. | The promotion fails and the task counts as possibly done. |

An executor must return the recorded result for a key it already completed. It
may run a failed operation again only when `attempt` is greater than the one it
recorded. It must not start new work after `deadlineAtMs`. A thrown error means
the result is not known. While a step waits, the
service polls after 1 s, doubling to 30 s, and writes nothing.

#### HTTP executors

`createHttpActionExecutor` sends actions to executors that run as their own
service. `parseActionExecutors` reads their declarations: a `name`, an
`endpoint`, the `actions` it runs and a `credentialRef` (`owner://<NAME>`).
Each action belongs to one executor. The endpoint must use HTTPS and needs a
credential. Plain HTTP is accepted only for `localhost`, `127.0.0.1` and
`[::1]`, where the credential is optional.

HoBo sends `PUT <endpoint>/executions/<key>` with an
`ActionExecutionRequestRecord` and, when one is declared, the credential as a
bearer token. The first call starts the operation and every later call with the
same key asks for its result. The executor must record the key before it starts,
or together with the effect. It answers `200` with an `ActionExecutionRecord`:

| `status` | Meaning |
|---|---|
| `ACTION_EXECUTION_STATUS_RUNNING` | Recorded and not finished. HoBo asks again. |
| `ACTION_EXECUTION_STATUS_SUCCEEDED` | Finished. The executor gives this answer for every later call. |
| `ACTION_EXECUTION_STATUS_FAILED` | The recorded `attempt` failed and left no effect. A request with a higher `attempt` runs it again. |

Answer `FAILED` only when the operation certainly did not take effect. Any
other HTTP status, no answer within 5 seconds or an answer HoBo cannot read
leaves the result open, and HoBo asks again until the deadline. Record a long
operation and answer `RUNNING` at once. Extra fields in the answer are ignored.

`onUnanswered` receives the cause of every such call. If the deadline passes,
the promotion's reasons name the last one:

| Reason | Cause |
|---|---|
| `action-executor-undeclared` | The executor that runs the action is no longer declared. |
| `action-credential-unavailable` | The credential could not be read, so nothing was sent. |
| `action-executor-unreachable` | No answer arrived. |
| `action-executor-refused` | The HTTP status was not `200`. |
| `action-executor-answer-invalid` | The answer was not an execution record for the key. |

`test/contracts/action-executor.pact.test.ts` holds both sides of this contract.

After a failure the service runs the ON_FAILURE hooks, restores the earlier
release and lets a running task reach a result. It then waits up to 30 minutes for that release to converge and undoes
tasks that succeeded or whose result is unknown, newest first and one at a time.
Each compensation has its own key and its own attempts. A task that definitely
failed is not undone. Compensations are withheld, with
`task-compensation-withheld`, when the restore was refused, no earlier release
exists, the restored release did not converge, a task step is unreadable, or an
earlier compensation did not finish. Withheld and failed compensations need an operator.

A newer build waits for an older promotion's open step until that step's
deadline, and for its owed compensations. The older promotion starts no further
task meanwhile. A promotion that is superseded after its steps finished does not
run compensations. Neither does a rollback, including the one a reviewed canary
makes when its time runs out.

## Review a pull request

Handle authenticated branch, build, close and cancel notifications with
`reconcilePullRequest` from `@hobo/cd-core/promotion`. Feed it the PR number and
an optional completed build (commit and immutable build ID) or failed build.
Run a single controller for each PR and send a reconciliation after each status
change. The host must read the current PR from the trusted repository, even on
replay. Only a trusted open head with the recorded repository, full commit and
`refs/pull/<number>/head` may start. The response includes the commit, builds,
absolute expiry, measured residual cost in micros, cleanup state and a URL only
after promotion and provider readiness.

Create a host with `createPreviewHost(store, provider, ctx)` and pass that same
host as `previewReservations` to `createPromotionService` for the existing CD
expiry sweep. Use a tenant-wide limit across all workers. The tenant journal
`cd-preview-budget-<hash>` folds `preview.Reserved` and `preview.Released` on
each operation. It retains prior allocations during replacement, refuses
conflicting ownership and holds the full quote until teardown confirmation.
An exhausted compare-and-append retry budget returns a conflict. Retry the
same notification after rereading the branch.

The provider owns a hard lifetime spend limit for each reservation and
must support idempotent operations keyed by Camp. Before provisioning,
`bindSynthetic` registers dedicated planning inputs under the allocated Camp.
Its environment is the first DNS label of the assigned hostname. Use only
synthetic data and credentials scoped to the assigned namespaces. The planner
rejects inheritance for these Camps. `publishIfCurrent` must atomically check
the live trusted head, lease, readiness and expiry and switch the route.
A replacement requires both explicit publication and independent observation
of a ready, published route before expiry. An inconsistent observation returns
`publication-unconfirmed`. Retry reconciliation with the same pull number.
The previous route remains allocated while the new publication is unconfirmed.
Malformed head or observation records fail parsing. Send JSON booleans for
trust and publication and a nonnegative safe integer for residual micros.
Only a positive authorization decision with proposal mode explicitly off can
control previews, and builds attestation must return the boolean `true`.
`release` must return draining while any owned resources remain, even when a
route has already disappeared. The sweep retries expired residuals after a
restart. Reconcile a closed PR again if cleanup is outstanding.

## Release the reviewed version

Run `reviewArtifactRelease` first for staging, then for production. Supply a
single-artifact SHA-256 build and distinct preview, staging and production
Camps. Select an applied pipeline for the same Bindle using `pipeline`,
`stagingNode` and `productionNode`. Each target must belong to its own
canary node with at least one stage below 100 percent and explicit
verification checks. Revision readiness alone cannot verify a canary.
For example, use a probe with a 60 second interval and the default ramp.
The service checks lineage, traffic capability and suite availability
before admission. For each target Camp it asks `VerifyPort.supports` about
every external verification suite and SUITE hook. The query must have no side
effects. A `false` answer refuses the promotion before any write. If the query
fails, the request throws without writing and the caller retries it. Every
runner must implement `supports`.
The driver requires a verified healthy predecessor at the target.
The route observer must independently attest the active Set and digest,
measurement time and consecutive healthy samples. Return no evidence when
the route cannot be measured. Preview evidence stays valid through release.
The review lists environment differences and resource changes. Approval
through the configured human approver covers those differences, exact prior
Set, validated sources, compatibility decision, thresholds, deadline and
the selected canary node. The approval shows its name, stage percentages
and a digest of its configuration. Reapply the pipeline and request a fresh
review after changing a check, hook, stage or target.
An irreversible data change requires a separate restore decision.

Submit the same review to `deliverArtifactRelease` after approval. The driver
checks the live plan again and runs the existing driver-only canary saga.
Keep the wait function cancellable and the route observer bounded. The first
half of the wait budget is for the canary. The remainder allows rollback
through the ordinary gate to the exact predecessor and a fresh route check.
Retry with the identical review after a restart. Receipts report the approver
and a conservative exposure bound from promotion request to observation.
Only a measured healthy route counts as restored. A refused or unverified
rollback requires operator attention. An invalid canary yields
`unverified-canary`. A changed approval binding yields `unapproved-drift`.
If the configuration changes during the gate and the candidate is never
applied, the receipt reports `canary-not-applied`.

## Verification boundaries

`review.proto` and `review.cue` own reservations, policies and provider observations. The
generated TypeScript parsers reject malformed input before admission. The
promotion tests exercise journal replay, controller retries, isolation,
expiry, compensation and drift through the actual saga and synthetic ports.
These package-local calls introduce no HTTP or PACT interface.
Run TLC on `proofs/ReviewLifecycle.tla` with its sibling configuration. The
bounded model covers two owners, three revisions, a capacity of three, atomic
reservation and release, and a measured rollback step within three ticks.
It checks allocation bounds, readiness before publication, at most one active
route per owner and restoration to the prior route. Two valid canary
configurations and an unavailable configuration can replace one another
between approval and admission. The model checks that the applied choice
equals the approved choice and that both were valid. It assumes atomic host
publication and timely provider operations. It cannot attest external routing,
provider billing or concurrent changes outside the controller.

Run `z3 proofs/Portfolio.smt2` from the package root. The five unsatisfiable
counterexamples cover admission within a limit, a stale reservation after
another writer advances the sequence, credit only after confirmed release,
the allocation of time between measurement and restoration, and withholding
the prior route's budget until both publication and teardown are confirmed
during replacement. Only integer one represents affirmative publication
evidence in the model. The final satisfiable query witnesses admission using
reclaimed capacity. Use a wait budget of at least two milliseconds and
representable timestamps. The time proof assumes bounded observation and
rollback operations. It cannot promise that a deployment will meet either
time limit.

The provider must return `draining` until it has reclaimed all owned resources
and permanently fenced every pending `bindSynthetic` for that Camp. Before
returning `released`, persist a Camp tombstone that survives provider restarts
and rejects all late writes, including work already in flight. A compensating
call after the ledger closes cannot guarantee cleanup of a late binding.
The ledger rechecks ownership after binding and requests cleanup of late
results. During replacement the controller retires the displaced published
routes independently of the new lifetime.

The release driver reads the exact applied Set ID from the promotion journal
and requires that Set, tenant, Camp, plan hash, predecessor and builds.
Rollback authorization and claim both bind the expected current Set.
A different promotion using the same artifact is left untouched.
