# POC Rollup Ledger

| POC | Source | Related Linear | Persona | BDD scenario | Vertical slice | Service boundaries | Pact contracts | Reference impl status | Disposition | Notes |
|---|---|---|---|---|---|---|---|---|---|---|
| Telemetry envelope contract | `src/draft/technical-proofs/telemetry-envelope-contract` | HOBO-104 | SRE on-call | Telemetry envelope preserves trace and export semantics before rollback decisions. | telemetry-slo-gate | TelemetryBoundaryExport; TraceContextQueue | telemetry-boundary-export; trace-context-queue | verified | implemented_in_reference_impl | Kept versioned envelope parsing, CloudEvents, and OTLP projection; robust tag checks now preserve the same fail-closed boundaries. |
| Trace context propagation | `src/draft/technical-proofs/trace-context-propagation-contract` | HOBO-241 | SRE on-call | Missing or malformed traceparent is repaired and recorded before queue handoff. | telemetry-slo-gate | TraceContextQueue | trace-context-queue | verified | implemented_in_reference_impl | Kept deterministic repair behavior; live queue implementation remains mocked. |
| OTEL traces pipeline | `src/draft/technical-proofs/otel-traces-pipeline-contract` | HOBO-253 | SRE on-call | OTEL trace export remains deterministic under mocked collectors. | telemetry-slo-gate | TelemetryBoundaryExport | telemetry-boundary-export | verified | implemented_in_reference_impl | Kept span export and provider-context preservation. |
| Metrics catalog pipeline | `src/draft/technical-proofs/metrics-catalog-pipeline-contract` | HOBO-257 | SRE on-call | Metric catalog export feeds SLO evaluation with declared dimensions. | telemetry-slo-gate | TelemetryBoundaryExport; SloPolicyGate | telemetry-boundary-export; slo-policy-gate | verified | implemented_in_reference_impl | Kept bounded-label metrics export; latest technical-proof change reconciled without changing the simulation. |
| Structured log pipeline | `src/draft/technical-proofs/structured-log-pipeline-contract` | HOBO-259 | SRE on-call | Structured logs preserve tenant/run attribution for incident inspection. | telemetry-slo-gate | TelemetryBoundaryExport | telemetry-boundary-export | verified | implemented_in_reference_impl | Kept correlated structured logging and secret redaction. |
| SLO as code | `src/draft/technical-proofs/slo-as-code-contract` | HOBO-111 | SRE on-call | SLO-as-code produces durable budget events consumed by rollback policy. | telemetry-slo-gate | SloPolicyGate | slo-policy-gate | verified | implemented_in_reference_impl | Kept OpenSLO-shaped definition and validation. |
| SLO computation engine | `src/draft/technical-proofs/slo-computation-engine-contract` | POC package | SRE on-call | Burn-rate computation fails closed on missing SLI samples. | telemetry-slo-gate | SloPolicyGate | slo-policy-gate | verified | implemented_in_reference_impl | Accepted as requirement evidence even without a direct child issue in the selected set. |
| SLO gated rollback analysis | `src/draft/technical-proofs/slo-gated-rollback-analysis-contract` | HOBO-303 | SRE on-call | Error-budget gate requires rollback on exhausted deployment SLO. | telemetry-slo-gate | SloPolicyGate | slo-policy-gate | verified | implemented_in_reference_impl | Kept rollback obligation behavior. |
| SLO gaming guard | `src/draft/technical-proofs/slo-gaming-guard-contract` | HOBO-322 | SRE on-call | SLO gaming changes are blocked before weakening rollback gating. | telemetry-slo-gate | SloPolicyGate | slo-policy-gate | verified | implemented_in_reference_impl | Kept mid-burn relaxation guard as negative evidence; refreshed for the validated leaf hardening, with simulation and Pact evidence unchanged. |
| Run Inspector projection | `src/draft/technical-proofs/run-inspector-projection-contract` | HOBO-264 | Incident commander | Run Inspector explains saga, actor, and replay evidence after compensation. | saga-compensation-recovery | ReliabilityStatusRollup | reliability-status-rollup | verified | implemented_in_reference_impl | Kept replay and diff evidence. |
| Cost signal contract | `src/draft/technical-proofs/cost-signal-contract` | HOBO-236 | FinOps lead | Versioned cost signals feed metering and quota decisions without live billing calls. | finops-budget-guard | MeteringCreditLedger; BudgetQuotaPolicyGate | metering-credit-ledger; budget-quota-policy-gate | verified | implemented_in_reference_impl | Kept schema semantics via downstream metering fixtures; latest technical-proof change reconciled without changing the simulation. |
| MeteringView projection | `src/draft/technical-proofs/metering-view-projection-contract` | HOBO-243 | FinOps lead | MeteringView rebuilds deterministic attributed spend before quota policy runs. | finops-budget-guard | MeteringCreditLedger | metering-credit-ledger | verified | implemented_in_reference_impl | Kept seq-pinned deterministic metering. |
| CreditLedgerView projection | `src/draft/technical-proofs/credit-ledger-view-contract` | HOBO-246 | FinOps lead | CreditLedgerView quotes marginal cost after free headroom is consumed. | finops-budget-guard | MeteringCreditLedger | metering-credit-ledger | verified | implemented_in_reference_impl | Kept free-headroom and list-price quote split; latest technical-proof change reconciled without changing the simulation. |
| Budget quota policy | `src/draft/technical-proofs/budget-quota-policy-contract` | HOBO-290 | FinOps lead | Budget and quota policy gates spend-incurring actions before apply. | finops-budget-guard | BudgetQuotaPolicyGate | budget-quota-policy-gate | verified | implemented_in_reference_impl | Kept allow-degraded and deny-without-context behavior. |
| Showback attribution | `src/draft/technical-proofs/showback-attribution-contract` | HOBO-293 | FinOps lead | Showback rows explain tenant/camp costs to humans and Run Inspector. | finops-budget-guard | MeteringCreditLedger; ReliabilityStatusRollup | metering-credit-ledger; reliability-status-rollup | verified | implemented_in_reference_impl | Kept run-level cost annotation path. |
| Shared cost attribution | `src/draft/technical-proofs/shared-cost-attribution-contract` | HOBO-325 | FinOps lead | Shared resource spend is allocated by tenant/camp without double charging. | finops-budget-guard | MeteringCreditLedger | metering-credit-ledger | verified | implemented_in_reference_impl | Kept exact-cent allocation and tenant showback. |
| Runaway spend circuit breaker | `src/draft/technical-proofs/runaway-spend-circuit-breaker-contract` | HOBO-306 | FinOps lead | Runaway spend trips a durable circuit before blast radius expands. | finops-budget-guard | BudgetQuotaPolicyGate | budget-quota-policy-gate | verified | implemented_in_reference_impl | Kept debounce and halt decision. |
| Cost degradation saga | `src/draft/technical-proofs/cost-degradation-saga-contract` | HOBO-311 | FinOps lead | Cost degradation applies a reduced tier without pretending production services exist. | finops-budget-guard | BudgetQuotaPolicyGate | budget-quota-policy-gate | simulated | integrated | Preserved as design input; reference uses budget-quota and cost guard for the executable degradation path; refreshed for the latest technical-proof change, with simulation and Pact evidence unchanged. |
| Observability cost guard | `src/draft/technical-proofs/observability-cost-guard-contract` | HOBO-318 | FinOps lead | Observability cost guard reduces telemetry volume instead of dropping safety signals. | finops-budget-guard | BudgetQuotaPolicyGate; TelemetryBoundaryExport | budget-quota-policy-gate; telemetry-boundary-export | verified | implemented_in_reference_impl | Kept detail-shed behavior preserving SLO/error/audit signals. |
| Failure taxonomy classifier | `src/draft/technical-proofs/failure-taxonomy-safe-fix-classifier` | HOBO-239 | Incident commander | Partial failures classify to compensation instead of unsafe auto-fix. | saga-compensation-recovery | SagaCompensationBoundary | saga-compensation-boundary | verified | implemented_in_reference_impl | Kept partial-failure classification. |
| Choreography saga engine | `src/draft/technical-proofs/choreography-saga-engine-contract` | HOBO-249 | Incident commander | Choreography saga records durable events and rolls back no-go failures. | saga-compensation-recovery | SagaCompensationBoundary | saga-compensation-boundary | verified | implemented_in_reference_impl | Kept no-go rollback and stale-lease negative case. |
| Saga compensation engine | `src/draft/technical-proofs/saga-compensation-engine-contract` | HOBO-268 | Incident commander | Compensation destroys provisioned dependencies in reverse topological order. | saga-compensation-recovery | SagaCompensationBoundary | saga-compensation-boundary | verified | implemented_in_reference_impl | Kept reverse topological destroy order. |
| Deployment strategy saga templates | `src/draft/technical-proofs/deployment-strategy-saga-templates-contract` | HOBO-274 | Incident commander | Deployment strategy templates provide the saga shape while provider execution remains mocked. | saga-compensation-recovery | SagaCompensationBoundary | saga-compensation-boundary | in_progress | integrated | Kept as strategy-shape evidence; full Harness rollout remains Progressive Delivery-owned. |
| Compensation escalation | `src/draft/technical-proofs/compensation-escalation-contract` | HOBO-315 | Incident commander | Failed compensation escalates with enough context for human review. | saga-compensation-recovery | SagaCompensationBoundary; ReliabilityStatusRollup | saga-compensation-boundary; reliability-status-rollup | simulated | integrated | Preserved in architecture and boundary map; not expanded into live human workflow. |
| Saga credit reconciliation spike | `src/draft/technical-proofs/saga-credit-reconciliation-spike` | HOBO-339 | Incident commander | Compensation and billing evidence reconcile after partial apply failure. | saga-compensation-recovery | SagaCompensationBoundary; MeteringCreditLedger | saga-compensation-boundary; metering-credit-ledger | verified | implemented_in_reference_impl | Kept compensation plan and billing reconciliation evidence. |
| Golden Suite chaos verification | `src/draft/technical-proofs/golden-suite-chaos-verification-contract` | HOBO-329 | SRE on-call | Golden Suite plus chaos evidence gates reliability status and rollback decisions. | golden-chaos-status-rollup | GoldenChaosBoundary; ReliabilityStatusRollup | golden-chaos-boundary; reliability-status-rollup | verified | implemented_in_reference_impl | Kept node-loss pass and blast-radius leak negative case. |
| Reliability SLA rollup | `src/draft/technical-proofs/reliability-sla-rollup-contract` | HOBO-334 | SRE on-call | SLA targets ratify to measured status and never render green on stale reads. | golden-chaos-status-rollup | ReliabilityStatusRollup | reliability-status-rollup | verified | implemented_in_reference_impl | Kept degraded status page and target ratification. |
| Alertmanager routing | `src/draft/technical-proofs/alertmanager-routing-contract` | POC package | SRE on-call | Alerts route from SLO burn into notification receivers. | telemetry-slo-gate | TelemetryBoundaryExport | telemetry-boundary-export | not_started | deferred | Deferred because this run proves rollback/status boundaries, not notification delivery. |
| OpenInference trajectory capture | `src/draft/technical-proofs/openinference-trajectory-capture-contract` | HOBO-335 | SRE on-call | AI telemetry is captured for generation/eval loops. | telemetry-slo-gate | TelemetryBoundaryExport | telemetry-boundary-export | not_started | out_of_scope_for_this_epic | Generation/AI-safety rollup owns executable OpenInference training path. |
| Connectivity cost feedback | `src/draft/technical-proofs/connectivity-cost-feedback-contract` | HOBO-172 | FinOps lead | Connectivity-tier cost feedback informs placement. | finops-budget-guard | MeteringCreditLedger | metering-credit-ledger | not_started | out_of_scope_for_this_epic | Networking/placement ownership; only cost boundary assumptions were retained; refreshed for the latest technical-proof change, with simulation and Pact evidence unchanged. |
| SLO promotion gate | `src/draft/technical-proofs/slo-promotion-gate-contract` | HOBO-303 | SRE on-call | Progressive promotion consumes SLO gate signals. | telemetry-slo-gate | SloPolicyGate | slo-policy-gate | not_started | split_follow_up | Progressive Delivery Harness owns promotion mechanics; this reference owns rollback evidence. |

## Cascade absorption

The telemetry leaf replaced fragile `typeof` checks with tag-based object and
string checks. CloudEvent decoding, trace metadata normalization, envelope
validation, and deterministic export remain covered by the existing telemetry
simulation and Pact boundary inventory.

## Cascade absorptions (batch five)

| Referenced proof | Change | Effect on this rollup |
|---|---|---|
| `src/draft/technical-proofs/openinference-trajectory-capture-contract` | latest validated leaf hardening | Trajectory capture and telemetry evidence unchanged. |
| `src/draft/technical-proofs/reliability-sla-rollup-contract` | latest validated leaf hardening | Reliability status and SLO evidence unchanged. |

## Cascade absorptions (83d9b5c92)

| Referenced proof | Change | Effect on this rollup |
|---|---|---|
| `src/draft/technical-proofs/run-inspector-projection-contract` | final validated leaf hardening | Run inspection evidence unchanged. |
| `src/draft/technical-proofs/runaway-spend-circuit-breaker-contract` | final validated leaf hardening | Spend circuit-breaker evidence unchanged. |
| `src/draft/technical-proofs/shared-cost-attribution-contract` | final validated leaf hardening | Shared-cost evidence unchanged. |
| `src/draft/technical-proofs/showback-attribution-contract` | final validated leaf hardening | Showback evidence unchanged. |
| `src/draft/technical-proofs/slo-gaming-guard-contract` | final validated leaf hardening | SLO gaming-guard evidence unchanged. |
| `src/draft/technical-proofs/slo-gated-rollback-analysis-contract` | final validated leaf hardening | SLO rollback evidence unchanged. |
| `src/draft/technical-proofs/slo-promotion-gate-contract` | final validated leaf hardening | SLO promotion evidence unchanged. |
| `src/draft/technical-proofs/structured-log-pipeline-contract` | final validated leaf hardening | Structured-log evidence unchanged. |

## Cascade absorptions (explanatory comment removal)

| Referenced proof | Change | Effect on this rollup |
|---|---|---|
| `src/draft/technical-proofs/alertmanager-routing-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/budget-quota-policy-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/choreography-saga-engine-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/connectivity-cost-feedback-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/cost-degradation-saga-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/cost-signal-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/credit-ledger-view-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/deployment-strategy-saga-templates-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/failure-taxonomy-safe-fix-classifier` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/golden-suite-chaos-verification-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/metering-view-projection-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/metrics-catalog-pipeline-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/observability-cost-guard-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/openinference-trajectory-capture-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/otel-traces-pipeline-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/reliability-sla-rollup-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/run-inspector-projection-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/runaway-spend-circuit-breaker-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/s6-05-observability-drift-loop-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/shared-cost-attribution-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/showback-attribution-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/slo-as-code-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/slo-gaming-guard-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/slo-gated-rollback-analysis-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/slo-promotion-gate-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/structured-log-pipeline-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/telemetry-envelope-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/trace-context-propagation-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
