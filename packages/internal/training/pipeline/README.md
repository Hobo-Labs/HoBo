# @hobo/training-pipeline

The champion/challenger promotion gate (ADR-0025 / ADR-0125, IMPL-003).
`aggregateEvalResults` folds graded samples into an `EvalResult`, and
`evaluatePromotionGate` decides promote-or-refuse through the three-lens gate:
conformance green, eval thresholds met over enough samples, and policy allows
the change. `aggregateEvalResults` records how many samples scored each metric
in `metricSampleCounts`; the gate refuses a floor metric scored on fewer than
`minSamples` samples even when the total sample count is enough. `promotionEventNames` maps the decision to the platform's
past-tense event names.

## Trajectory capture (OTel / OpenInference span emission)

`createTrajectoryCapture` starts/ends spans around agent actions — `AGENT`
step, `TOOL` call, `LLM` call, `EVALUATOR` run (any OpenInference span kind) —
producing OTel-shaped span records (`traceId`/`spanId`/`parentSpanId`, name,
start/end times, status) whose attributes follow the OpenInference semantic
conventions (`openinference.span.kind`, `input.value`/`input.mime_type`,
`output.value`/`output.mime_type`). W3C trace context propagates end to end:
an inbound `traceparent` is joined (`parseTraceContext`/`formatTraceparent`),
and every span handle exposes the `traceparent` to hand downstream. Only
traceparent version `00` is accepted. A remote parent is not a span of the
trajectory, so spans started without a local parent keep an empty
`parentSpanId`. `assembleTrajectory` requires exactly one root and counts any
span whose parent is not in the set as a root.

Finished spans leave through the `SpanExporterPort`;
`createInMemorySpanExporter` collects them for tests and assembly.
`assembleTrajectory` (or `capture.toTrajectory`) lowers the span records to
the generated `Trajectory` wire shape (`@hobo/core`
`data-models/training_engine.proto`) and re-ingests them through core's
`parseTrajectory`, so a captured trajectory is exactly the stored record
`@hobo/training-agentv` grades — capture → grade → aggregate → promotion gate
is a closed loop. `trajectoryCapturedEvent` wraps the result as a
`training.TrajectoryCaptured` fact riding the same `training.*` family as
`promotionEventNames`, with the trajectory's traceparent on `meta`.

The generated `OpenInferenceSpan` has no status field, so assembly writes the
span status into the `otel.status_code` and `otel.status_message` attributes.
The `reward` passed to `assembleTrajectory` only records what was known at
capture time. `@hobo/training-agentv` computes the authoritative reward when it
grades the trajectory.

Honest scope: this package emits span *records* through a port — no OTel SDK
dependency and no bundled network exporter. A real OTLP/OpenInference exporter
(Phoenix, Tempo, Datadog, ...) is an adapter someone wires to
`SpanExporterPort` later.

## Honest scope

Implemented: the pure gate function, eval aggregation, threshold/eval-result
parsers, the decision-to-event-name mapping, and trajectory capture (span
records via a port, trajectory assembly, and the `training.TrajectoryCaptured`
envelope). The fourth lens (Trace) rides the event log, not the decision
record. Deliberately not here: no training run, no eval execution, no event
store — the gate is a pure function over recorded eval results; the
event-sourced promotion loop around it (the Yard's promotion actor) lives in
the runtime, not in this package.

## Commands

```bash
pnpm --filter @hobo/training-pipeline run build
pnpm --filter @hobo/training-pipeline run typecheck
pnpm --filter @hobo/training-pipeline run lint
pnpm --filter @hobo/training-pipeline run test
```

## Parse, don't validate

Untrusted eval inputs cross one parser boundary: `parseEvalResult` and
`parsePromotionThresholds` return deep-frozen derived types over the generated
proto messages (`EvalResult`, `PromotionThresholds`, `LensFlags`,
`ChampionChallenger`), enforcing the CUE-mirrored invariants (scores in
`[0, 1]`, non-empty refs); failures throw `PromotionGateParseError`.
`evaluatePromotionGate` consumes only those parsed values and returns a frozen
`PromotionDecision` — parse, don't validate. Wire forms live in
`data-models/promotion_decision.proto` with CUE constraints alongside.

Trajectory capture has the same boundary discipline: `parseTraceContext`
rejects malformed traceparents, `parseCapturedSpan` rejects unfinished spans,
pre-epoch or end-before-start timestamps, bad ids, and unknown kinds (all as
`TrajectoryCaptureParseError`), and `assembleTrajectory` re-parses every span
record before the result round-trips core's generated `Trajectory` shape via
`parseTrajectory`. Span attributes are built with `Object.fromEntries`, so an
attribute named `__proto__` stays data.

## Position in the event architecture

The gate itself hosts no actor and holds no state. In the platform loop,
`RequestPromotion` is the command; a promote emits `training.Promoted` and
`impl.Promoted`, a refusal emits `eval.GateFailed` (via `promotionEventNames`);
the Yard's promotion actor calls this gate; eval results are read from and
decisions appended to the platform event store; a promotion projection folds
those events into current-champion state, and the promoted training artifact is
the snapshot applied at instantiation.

## Provider contract inventory

Every surviving generation-pipeline Pact is replayed against its real
in-process provider by the owning package's default `test` script, which CI
runs for affected packages. A provider that stops honouring its Pact fails
that package's tests.

| Pact | Consumer | Provider | Implementation | Replay test |
| --- | --- | --- | --- | --- |
| [`promotion_gate`](./contracts/pacts/promotion_gate.pact.json) | `TrainingLoopConsumer` | `PromotionGateProvider` | `evaluatePromotionGate` in `@hobo/training-pipeline` | [`gate.test.ts`](./test/gate.test.ts) |
| [`evals-promotion-verdict`](../evals/contracts/pacts/evals-promotion-verdict.pact.json) | `hobo-gatekeeper` | `evals-engine` | `scoreRubric` and `evaluatePromotionGate` in `@hobo/training-evals` | [`evals.test.ts`](../evals/test/evals.test.ts) |
| [`training-engine-optimize`](../core/contracts/pacts/training-engine-optimize.pact.json) | `hobo-training-pipeline` | `hobo-builtin-training-engine` | `createBuiltinTrainingEngine` in `@hobo/training-core` | [`optimizer.test.ts`](../core/test/optimizer.test.ts) |
| [`training_engine_optimize`](../../providers/training/ax/contracts/pacts/training_engine_optimize.pact.json) | `TrainingLoopConsumer` | `AxTrainingEngineProvider` | `createAxTrainingEngine` in `@hobo/training-ax` | [`engine.test.ts`](../../providers/training/ax/test/engine.test.ts) |
| [`live_eval_grade`](../../providers/training/agentv/contracts/pacts/live_eval_grade.pact.json) | `TrainingLoopConsumer` | `AgentVLiveEvalProvider` | `createAgentVLiveEvalGrader` in `@hobo/training-agentv` | [`grader.test.ts`](../../providers/training/agentv/test/grader.test.ts) |

The AX replay injects a mock model, and the AgentV replay uses its
deterministic metrics. Neither proves a hosted model or remote grader.

### Retired contracts

Five Pacts described the draft generation reference app. They were removed with
`src/draft` in [#3380](https://github.com/Hobo-Labs/HoBo/pull/3380), have no
provider in this repository and are not supported contracts:

- `generation-certification-registry`
- `generation-sandbox-validation`
- `human-approval-safety-gate`
- `training-promotion-policy-gate`
- `training-trajectory-store`

## Testing

The package `typecheck` covers every file under `test/`.
