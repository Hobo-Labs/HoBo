# `@hobo/cd-core/rollout` — rollout orchestrator (WP10)

Progressive exposure for one promotion, Camp by Camp and stage by stage
(C3, C4, C5, D7, D8, D12). The promotion saga (WP6) calls
`plan` then `run`; the CD service (WP12) calls `tick` every
`CD_DEFAULTS.serviceTickMs`.

| File | Role |
|---|---|
| `orchestrator.ts` | `createRolloutOrchestrator`: plan, run, rollback, get, tick |
| `lowering.ts` | D7 lowering onto traffic rungs; stage percents from `CD_RAMP_DEFAULTS` |
| `routing.ts` | the neutral `stable`/`candidate` stage `RoutingPlan` |
| `journal.ts` | the `cd-rollout-<id>` ledger: bodies and the pure fold |
| `capacity.ts` | canary capacity through the shared hosting budget authority |
| `analysis.ts` | optional analysis-webhook `HealthSource` (status-gate and json-metric dialects) |
| `canary-trial.ts` | one bounded staging canary reduction, journaled under the Camp lease |
| `reasons.ts` | every typed failure with its remediation |
| `../adapters/harness.ts` | `RolloutEngine` over `OpenDeliveryEngine` (durable command ledger) |
| `../adapters/traffic.ts` | `TrafficShifter` over Station `executeRoutingCutover` |

## How a rollout runs

1. **Lowering (D7, I6).** For each target Camp the strategy is lowered onto
   the provider's declared traffic offerings, ranked `edge.canary` →
   `lb.weighted` → `dns.weighted` → `inprocess.weighted`. The rung and every
   rung skipped above it are recorded in `rollout.Lowered`. A canary,
   blue/green or experiment with no rung — or with a fallback forbidden by the
   `rollout.no-fallback` obligation — is refused with
   `progressive-unsupported`. Nothing is downgraded silently; an unspecified
   strategy lowers to canary.
2. **One ramp engine (D8).** `run` starts a staged `OpenDeliveryEngine`
   record: one stage per stage percent, the target Camps as ordered target
   groups (one Camp per group, `maxFailures` 0), `traffic: "flag-only"`, no
   auto-rollback. Ramps are `CD_RAMP_DEFAULTS` (canary `[5, 25, 50, 100]`,
   blue/green `[100]`, experiment `[50]` then `100`).
3. **Per Camp and stage**, each step recorded before its effect:
   capacity reservation (`hosting-budget`) → the reconciler must report the
   promoted Set `CONVERGED` → blue/green verifies the idle side → boundary
   checks (change windows, experiment conclusion, stage approval) → shift
   intent → Station cutover → observed split → verification → engine advance.
4. **Observation is authoritative (I5).** A provider acknowledgement is never
   convergence; the stage proceeds only when `TrafficShifter.status` reports
   the stage plan active and fully realized. A shift whose outcome is ambiguous
   is resolved by observation, never retried blindly.
5. **Fail closed.** FAIL, INCONCLUSIVE, a passed progress deadline
   (`VerificationSpec.progress_deadline_ms`, default
   `CD_DEFAULTS.verificationProgressDeadlineMs`), a rejected experiment, a
   denied approval or a refused capacity reservation rolls back. A reconciler
   report of `BLOCKED` on the promoted Set never progresses, so it rolls back at
   once (`rollout-camp-blocked`, carrying the reconciler's reasons) instead of
   waiting out the progress deadline.
6. **Rollback (D12, I7).** Zero exposure through Station cutover (the reverse
   cutover to the stable backend), then a rollback Delta (`intent: rollback`,
   base = the promoted Set, builds = the predecessor Set's) opened on the
   Delta ledger for the promotion gate to decide and the reconciler to apply.
   The orchestrator never applies a Set (I2). That Delta records intent and
   target only (no changes); the promotion saga's concrete rollback Delta on
   the same base supersedes it (`delta-superseded`), so compensation is never
   refused as `delta-overlap`.

## Architecture notes

- **Commands, events, actors.** `plan`/`run`/`rollback`/`tick` are commands.
  Each decision appends an event to the rollout ledger on the durable event
  store with an expected-seq CAS, so one rollout behaves as a single-writer
  actor: two drivers can never both shift a Camp (I4, I12).
- **Event store, projections, snapshots.** The ledger is the whole truth.
  `foldRollout` is the projection (a materialized view of the rollout) that
  `get` reads; the engine adapter rebuilds its in-memory `OpenDeliveryEngine`
  snapshot from its own command ledger. No separate read store is needed:
  every read store view is a fold of the same streams, so replay equals live
  (I8; `test/rollout/golden-journal.test.ts`).
- **Parse, don't validate.** Ledger bodies are protobuf JSON of the generated
  records (`RolloutPlanRecord`, `ReasonRecord`, `ObligationRef`) decoded once
  at the fold into derived types (`RolloutLedgerState`); stage percents are
  parsed by `stagePercentsFor` into an `Outcome`, never re-checked downstream.
  `data-models/rollout.cue` constrains the same records and bodies, and
  `test/rollout/cue.test.ts` proves the two boundaries agree.
- **Streams.** `cd-rollout-<rolloutId>` (orchestrator ledger) and
  `cd-rollout-engine-<rolloutId>` (engine command ledger). Both ids are local
  to this module; the frozen `CD_STREAMS` has no rollout entry.
- **Event types.** Every ledger type is `rollout.<PastTenseFact>` beside the
  frozen `rollout.Lowered` / `rollout.EvidenceObserved`, so a durable journal
  (`@hobo/data-eventstore-sqlite`, `@hobo/data-eventstore-postgres`) accepts it:
  `rollout.RampStarted`, `CapacityReserved`, `ShiftRequested`, `Shifted`,
  `TrafficObserved`, `VerificationStarted`, `StageVerified`,
  `StageApprovalRequested`, `Held`, `Released`, `Advanced`, `RollbackStarted`,
  `RollbackDeltaOpened`, `Finished`, and `rollout.EngineCommanded` on the
  engine stream. (`rollout.Started` / `rollout.ApprovalRequested` belong to
  the OpenDelivery port in `@hobo/identity-core` with other bodies, hence
  `RampStarted` / `StageApprovalRequested`.) A stream with an unsupported fact raises
  `UnsupportedRolloutEvent` (`rollout-journal-unsupported`), identifying its
  stream, sequence and event type. The orchestrator checks both ledgers before
  dispatching work. The service discovers pending work from `rollout.Lowered`.
  `test/rollout/durable-journal.test.ts` runs
  plan, run and rollback on a real SQLite journal with the real desired state
  and reconcile transport.
- **PACT.** `test/rollout/pacts/analysis-webhook.pact.json` (verified by
  `test/rollout/analysis.test.ts`). The Station cutover boundary is exercised
  against the real `executeRoutingCutover` in `test/rollout/traffic.test.ts`.

## Metrics (TelemetrySink)

| Metric | Kind | Attributes |
|---|---|---|
| `hobo.cd.rollout.lowered` | counter | rollout, Camp, strategy, offering, fallback, refusal code |
| `hobo.cd.rollout.shifts` | counter | Camp, percent, realized |
| `hobo.cd.rollout.stages` | counter | Camp, percent |
| `hobo.cd.rollout.held` | counter | reason code |
| `hobo.cd.rollout.rollbacks` | counter | reason code |
| `hobo.cd.rollout.completed` | counter | status |
| `hobo.cd.rollout.duration` | histogram (ms) | status |
| `hobo.cd.rollout.tick_errors` | counter | rollout |
| `hobo.cd.canary_trial.transitions` | counter | Camp, rollout, trial state |

## Runbook

**`rollout-journal-unsupported`.** The error identifies the first event that the
current rollout or engine ledger cannot interpret. Its position may represent a
traffic shift, a reservation, or a rollback already in flight. A terminal
failure would tell the promotion saga to compensate, so commands raise the
error and leave the journal and effects at their recorded positions.

For inspection, take a consistent offline copy of the journal, keep the
original with its checksum, and retain the matching software revision. If
continuation requires a derived copy, verify every changed event against its
original stream, sequence, event ID, global position and payload. Retain both
checksums and the event-name mapping. A journal export includes the event
name, so the original remains the record for previously exported frames.
Verify the plan, recorded effects and provider observations before choosing
which copy to resume under a single writer.

**A rollout is stuck in `running`.** Read the ledger
(`cd-rollout-<id>`). The last event names the step:
`ShiftRequested` without `Shifted` means the cutover call is in flight or
died — the next tick observes the plan's status, it never re-shifts.
`Shifted` without `TrafficObserved` means the provider acknowledged but the
split is not observed (`rollout-traffic-unconverged` at the deadline): check
the Station routing state for the plan id. `VerificationStarted` without
`StageVerified` means the verification engine has no verdict yet; after twice
the progress deadline the rollout fails closed.

The default Station shifter records `cd.TrafficDispatchRequested` before
each provider write. Custom shifters created with `createCutoverTrafficShifter`
use the same protection when supplied the shared durable `store`. Competing
workers share one dispatch claim per tenant, Camp and stage plan. Compensation
records a second claim on that stream. Use the routing context's `revalidate`
hook to check the exact active plan and its authority after checkpointing.
The shifter confirms that the expected plan is still active and fully
realized before either write. After an interrupted dispatch, check
the live Station route and the rollout ledger. Repeating the same shift
returns a pending result without issuing another provider write. A cancelled
run cannot acknowledge a successful stage, even if its provider finished.

**`awaiting-window`.** A change window is closed for a target Camp. The
rollout resumes on the first tick after it opens. To proceed early, record a
governed override (`window.override`, ≤ 4 h). A rollback held by
`rollout-rollback-window-closed` means a freeze forbids rollback: override it
if the rollback must run now.

**`awaiting-approval`.** The plan carries the `rollout.stage-approval`
obligation; approve the request named in the reason's subject through the
approval port. Denied or expired approvals roll back.

**`progressive-unsupported`.** No declared traffic offering realizes the
strategy on a Camp. Add a traffic profile for the provider, or promote with
`ROLLOUT_STRATEGY_ALL_AT_ONCE` explicitly. Re-planning with new offerings gets
a new rollout id.

**`failed` with `rollback-non-convergeable`.** Zero exposure was not observed
before the deadline (needs-human). Restore routing at the Station to the
stable backend, confirm `TrafficRoutingPort.status`, then close the incident;
the ledger is terminal and no further work is emitted.

**`rolled-back` with `rollback-delta-opened`.** The rollback Delta named in
the reason subject is open; the promotion gate decides it and the reconciler
applies the predecessor Set. `rollback-no-predecessor` names Camps with no
previous Set: tear them down with intent `down` if needed.

**Capacity refusals.** `canary-capacity-unavailable` comes from the hosting
budget authority; `canary-capacity-unconfigured` means the gate attached a
`hosting-budget` obligation but no capacity port is composed (WP18).

### Optional delivery advice and supervised reversal

Construct `createDeliveryAdvisor` only inside the trusted delivery service.
Bind a tenant-authorized desired state reader and an application error-rate
release monitor to one Camp, current Set, predecessor Set and policy digest.
The injected checks must verify both artifact identities, CI, compatibility,
tested reversal, capacity, windows, posture and budget for that exact binding.
Re-evaluate against authoritative state on every call. Never pass checks
from agent output. The advisor returns a recommendation and digest, with
a lifetime capped at one minute from observation. It cannot deploy or build.

Keep reversal disabled unless an independent approval service and the
existing exclusive rollout lease are available. Wire
`createSupervisedReversal` to the governed promotion service and a trusted
`authorizeAndLease` implementation. That implementation must authenticate
the owner, check the current policy digest and exact single-use approval,
and hold the environment lease until the supplied callback finishes.
Return without invoking the callback on denial or loss of ownership.
The callback checks expiry, separation from the requesting principal,
current reconciliation fence, traffic and artifact evidence again, then
requests rollback to the verified predecessor with an expected-current
precondition. A returned promotion is a request. Confirm recovery from the
actual application and target before resolving any incident. Production
composition and staging qualification are separate from this library.

### Supervised predecessor recovery

Use `createSupervisedRemediation` only for one incident and one Camp.
Bind the same stable incident digest for all alerts and actor retries.
Keep the feature disabled by default. The host supplies the trusted
delivery advisor, desired state reader, promotion service, durable event
store, independent running-application probe and on-call outbox destination.

1. Authenticate the enrolled agent and map `authorizeAndLease` to the
   operator's single-use reversal approval. Use the same exclusive Camp
   lease as ordinary CD. Verify the exact incident, evidence, predecessor,
   current Set and policy. Never source actor identities from agent output.
2. Have `current` return the live lease, authenticated human reviewer and
   preauthorized service executor only while that approval remains valid.
   They must be distinct from one another, the agent and the owner. Keep
   the fence valid through dispatch and enforce it at the destination.
   The existing promotion service authorizes the service principal and
   enforces expected-current, retention, freeze and rollback gates.
3. Call `attempt(evidence, ctx)` once. A reservation is durable before
   dispatch. If another operation holds the Camp, nothing was changed, so
   `attempt` repeats the same request each second. It stops when the lease,
   approval or proposal expires, and then escalates. Any other refusal or error is
   uncertain and is never repeated. Pass `wait` to replace the timer.
   An accepted rollback only means a request was recorded.
   Run `verify(ctx)` independently after restart and until the deadline.
   Require fresh Crew convergence and a separate healthy application probe
   on the exact restored Set and builds. Bound the probe with a host timeout.
   Read observations only from the trusted Camp reconciler. Each v2
   remediation record carries the reservation's positive decimal fence.
   A matching or later lease in that Camp can confirm convergence. Stale
   or malformed observations cannot confirm recovery. Keep polling until
   the deadline, then escalate once.

   Before switching journal versions, pause admission and drain outstanding
   v1 attempts with the original watchdog. Reconcile their destination
   receipts and running applications independently. The v2 reader refuses
   histories without a consistent fence floor. Preserve incompatible
   streams for manual review and never invent a floor or replay a dispatch.
4. On uncertainty, stop writes and reconcile the promotion and actual
   destination. A failed or expired attempt records one escalation with
   an atomic outbox message. Deduplicate paging by that message key.
   Inspect `timeline(ctx)` and retain the ordered journal. Never erase
   a reservation or mint another incident to retry the same rollback.

Disable new attempts on policy or budget loss. Continue the verification
watchdog for outstanding work. Manual and deterministic rollback retain
their existing authorization and execution paths.

### Staging canary trial

`createCanaryTrial` lets a host reduce one staging canary from 5% to 0% once,
hold it for 20 seconds to 2 minutes and return it to 5%. It is off unless the
host passes `canaryTrials` to `createCdService`. It never changes the desired
Set. Any environment other than `staging` is refused when the host starts.

A trial can start only while a single-Camp canary is at its observed 5% stage,
its verification has no verdict, its change windows are open now and at the
deadline, and this host holds the Camp lease. The delivery advisor must
recommend a reversal, and an observer other than the agent and the operator
must have measured the 5% share over at least 100 requests.

| Mode | What it does |
| --- | --- |
| `shadow` | Reports that it would act. Journals nothing and moves no traffic. |
| `manual` | Asks for approval of one incident after the regression appears. |
| `preauthorized` | Asks for approval when the canary reaches 5%, then acts without a further question if a regression appears. |

The operator grants a trial by approving the agent's `canary-trial` proposal.
A grant lasts at most an hour, must cover the whole trial and fits one rollout.
A changed Set, rollout, policy, operator, observer or duration voids it.

Every attempt is journaled in `cd.canary-trial/<hash of tenant and Camp>`
under the Camp lease's fence before any traffic moves:

| State | Meaning |
| --- | --- |
| `reserved` | The rollout's only attempt is spent. Nothing has been dispatched. |
| `reduced` | The rollout ledger holds the trial and the 0% shift was requested. |
| `confirmed` | The observer measured 0% independently. |
| `restoring` | The deadline passed and the 5% shift is due. |
| `restored` | The provider reports the 5% plan as active. The rollout continues. |
| `completed` | The observer measured 5% again. |
| `escalated` | The reduction or the return was not confirmed. A person must look. |
| `superseded` | The rollout rolled back or, after a confirmed reduction, moved on before the observer measured 5% again. |
| `abandoned` | The host stopped between the reservation and the rollout ledger. The ledger then refuses the attempt. |

A restart resumes from this journal. It never repeats the reduction: a lost
acknowledgement is resolved by reading the provider. Attempts for a Camp are at
least 15 minutes apart.

The host checks its lease, the deadline and cancellation again after recording
the start and before requesting 0%. After reading the provider's status it
checks the rollout ledger and lease again before requesting 5%. This keeps a
delayed response from undoing another host's rollback.

The deadline runs on its own one-second timer and reads only the journal and
the provider's routing status. It also counts the hold by elapsed time, so a
clock that steps back does not extend it. A stalled advisor, metrics source, approval or
delivery step does not delay it. If the host stops, the next host to win the
Camp lease restores the split. While no host runs, all traffic stays on the
stable version.

The rollout waits during a trial. If the split is still not restored one
progress deadline after the trial's own deadline, the rollout rolls back.

**To stop a trial early**, run `hobo cd abort <promotion-id>`. The rollout
rolls back and the trial ends as `superseded`. If the return to 5% was already
requested, the rollback first waits up to a minute for it to land, then removes
the candidate again. Until then the candidate has 0%.

**When `canary-trial:<camp>` is unhealthy**, read its detail. `escalated` and
`halted` need a person to compare the Station's active plan with the rollout
ledger. The rollout continues only if the ledger recorded the restored split.
Otherwise it rolls back at the progress deadline. A refused return to 5% is
tried again. A return that the provider took but never reports as active is
not. `unavailable` and `timed out` name the job that failed and clear on the
next successful pass. Keep the journal; a new trial needs a new rollout.

A trial restarts the 5% stage's verification once the split is back, so a
verdict reached while the candidate had no traffic does not count.

## Optional release review

Pass the trusted delivery advisor and a session-bound runner resolver to
`createReleaseReview`. The host selects the authorized provider, enforces
the budget before inference and accounts for usage even on invalid replies.
Use a tool-free runner with a 4,096 input and 512 output token ceiling.
Only the five paired rates, request counts, limit, artifact digests, evidence
digest and expiry enter the prompt. The runner receives no deployment port,
credential or suggested answer.

Scope, compatibility, provenance and capacity checks run before resolution.
Advice requires high confidence, matching evidence and agreement with the
deterministic recommendation after a second read. The inference deadline
is the earlier of 15 seconds or evidence expiry. Disagreement, provider
failure and malformed output return a hold. Treat the summary as advisory.
To disable inference, stop invoking the review and keep the original
advisor, promotion gate and supervised reversal in service.
