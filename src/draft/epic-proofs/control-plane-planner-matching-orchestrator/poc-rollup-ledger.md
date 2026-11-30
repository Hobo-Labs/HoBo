# Control Plane POC Rollup Ledger

| POC | Source | Related Linear | Persona | BDD scenario | Vertical slice | Service boundaries | Pact contracts | Reference impl status | Disposition | Notes |
|---|---|---|---|---|---|---|---|---|---|---|
| Control-plane event schemas | `src/draft/technical-proofs/control-plane-event-schema-contract` | HOBO-39 | Platform engineer | Plan emits auditable events | Planning/matching | EventStore and DeploymentView | EventStoreActorHost, DeploymentViewProjection | verified | implemented_in_reference_impl | Event vocabulary becomes simulation event transcript. |
| DeploymentPlan / ResourcePlan DAG IR | `src/draft/technical-proofs/deployment-plan-ir-contract` | HOBO-41 | Platform engineer | Plan resources into DAG | Planning/matching | Manifest collector, catalog | ManifestIrCollector, ResourceDefinitionCatalog | verified | implemented_in_reference_impl | DAG and content hash kept. |
| Resource Definition + Driver ports | `src/draft/technical-proofs/resource-definition-driver-contract` | HOBO-45 | Platform engineer | Resolve definitions by context | Planning/matching | Catalog, driver adapter | ResourceDefinitionCatalog, DriverAdapterBoundary | verified | implemented_in_reference_impl | Ambiguous definitions require match decision. |
| CloudProvider / Capability / IacProvider ports | `src/draft/technical-proofs/provider-port-contract` | HOBO-47 | Platform engineer | Negotiate provider capability | Planning/matching | Capability registry, driver adapter | CapabilityRegistry, DriverAdapterBoundary | verified | implemented_in_reference_impl | Provider implementation remains mocked. |
| Deployment Set + Delta projection | `src/draft/technical-proofs/delta-set-apply-reconcile-contract` | HOBO-50 | Release manager | Apply Delta to immutable Set | Reconciliation | Deployment Set store | DeploymentSetStore | verified | implemented_in_reference_impl | Delta/Set refs are fixture-backed. |
| Matching specificity vectors | `src/draft/technical-proofs/matching-specificity-vectors` | HOBO-55 | Platform engineer | Explain why a definition won | Planning/matching | Resource Definition catalog | ResourceDefinitionCatalog | verified | implemented_in_reference_impl | Catalog hash and stable tiebreak kept; latest technical-proof change reconciled without changing the simulation. |
| Self-host bootstrap ordering spike | `src/draft/technical-proofs/self-host-bootstrap-ordering-spike` | HOBO-59 | DevOps platform owner | Seed handover order is safe | Self-host bootstrap | Bootstrap handover, Identity broker | BootstrapHandoverBoundary, IdentityTokenBroker | verified | implemented_in_reference_impl | Spike informs hard ordering. |
| Planner DAG skeleton | `src/draft/technical-proofs/planner-dag-skeleton-contract` | HOBO-61 | Platform engineer | Manifest becomes dependency DAG | Planning/matching | Manifest collector | ManifestIrCollector | verified | implemented_in_reference_impl | Pure planning function kept. |
| Matching engine skeleton | `src/draft/technical-proofs/matching-engine-skeleton-contract` | HOBO-64 | Platform engineer | Gather/filter/score/pick | Planning/matching | Resource Definition catalog | ResourceDefinitionCatalog | verified | implemented_in_reference_impl | Winner and rejected candidates recorded. |
| ResourceActor FSM | `src/draft/technical-proofs/resourceactor-fsm-contract` | HOBO-68 | Release manager | Resource lifecycle is replayable | Reconciliation | EventStore and ActorHost | EventStoreActorHost | verified | implemented_in_reference_impl | State names drive simulation transcript. |
| Executor skeleton | `src/draft/technical-proofs/executor-skeleton-contract` | HOBO-72 | Release manager | Apply runs in sandbox | Reconciliation | Executor sandbox, Identity broker | ExecutorSandbox, IdentityTokenBroker | verified | implemented_in_reference_impl | Ambient credentials denied. |
| Orchestrator choreography skeleton | `src/draft/technical-proofs/orchestrator-choreography-skeleton-contract` | HOBO-73 | Release manager | Dependencies self-activate | Reconciliation | EventStore and ActorHost | EventStoreActorHost | verified | implemented_in_reference_impl | Actor order derived from DAG. |
| Capability negotiation | `src/draft/technical-proofs/capability-negotiation-contract` | HOBO-78 | Platform engineer | Unsupported require is rejected | Planning/matching | Capability registry | CapabilityRegistry | verified | implemented_in_reference_impl | Static and deploy-time feedback preserved. |
| Region/objective ranking | `src/draft/technical-proofs/region-objective-ranking-contract` | HOBO-81 | Platform engineer | Rank by objective with pinned input | Planning/matching | Objective ledger | ObjectiveLedger | verified | implemented_in_reference_impl | Pinned objective evidence kept. |
| Camp mapping sugar compiler | `src/draft/technical-proofs/camp-mapping-sugar-compiler` | HOBO-82 | Platform engineer | Inline mapping lowers to definitions | Planning/matching | Resource Definition catalog | ResourceDefinitionCatalog | verified | implemented_in_reference_impl | Sugar is not separate runtime. |
| Author-time capability feedback | `src/draft/technical-proofs/author-time-capability-feedback-contract` | HOBO-86 | Platform engineer | Remediation appears before deploy | Planning/matching | Capability registry | CapabilityRegistry | verified | implemented_in_reference_impl | Feedback is advisory plus enforced later. |
| ResourceActor reconcile loop | `src/draft/technical-proofs/resourceactor-reconcile-loop-contract` | HOBO-95 | Release manager | Reconcile changed nodes only | Reconciliation | EventStore, Executor, Driver adapter | EventStoreActorHost, ExecutorSandbox, DriverAdapterBoundary | verified | implemented_in_reference_impl | Same loop handles edge and level triggers. |
| Driver-dispatch routing | `src/draft/technical-proofs/driver-dispatch-routing-contract` | HOBO-97 | Release manager | Route to driver taxonomy | Reconciliation | Driver adapter | DriverAdapterBoundary | verified | implemented_in_reference_impl | Terraform/template/echo/container/webhook are mocked. |
| Delta to Set apply | `src/draft/technical-proofs/delta-set-apply-reconcile-contract` | HOBO-103 | Release manager | Apply Set triggers incremental reconcile | Reconciliation | Deployment Set store | DeploymentSetStore | verified | implemented_in_reference_impl | Co-located with HOBO-50 POC. |
| Choreographed compensation | `src/draft/technical-proofs/choreographed-compensation-contract` | HOBO-109 | SRE operator | Rollback destroys reverse dependencies | Safety/recovery | EventStore and ActorHost | EventStoreActorHost | verified | implemented_in_reference_impl | Reverse order kept. |
| Self-host bootstrap saga | `src/draft/technical-proofs/self-host-bootstrap-saga-contract` | HOBO-359 | DevOps platform owner | Seed Yard hands over Identity | Self-host bootstrap | Bootstrap handover, Identity broker | BootstrapHandoverBoundary, IdentityTokenBroker | verified | implemented_in_reference_impl | Duplicate bootstrap blocked. |
| Dispatcher placement and dispatch | `src/draft/technical-proofs/dispatcher-maximize-credits-contract` | HOBO-363 | SRE operator | Dispatch uses pinned credit view | Safety/recovery | Objective ledger | ObjectiveLedger | verified | implemented_in_reference_impl | Shares ledger boundary with ranking. |
| Drift detection loop | `src/draft/technical-proofs/drift-detection-loop-contract` | HOBO-366 | SRE operator | Refresh emits drift evidence | Safety/recovery | Drift refresh provider | DriftRefreshProvider | verified | implemented_in_reference_impl | No live provider refresh. |
| Adopt-in-place resources | `src/draft/technical-proofs/adopt-in-place-contract` | HOBO-369 | SRE operator | Adopted resources are detect-only | Safety/recovery | Drift refresh provider, Set store | DriftRefreshProvider, DeploymentSetStore | verified | implemented_in_reference_impl | `drift-detect-only` lifecycle kept; latest technical-proof change reconciled without changing the simulation. |
| Drift orphan sweep | `src/draft/technical-proofs/drift-orphan-sweep-contract` | HOBO-373 | SRE operator | Orphans are swept by tag evidence | Safety/recovery | Drift refresh provider, Driver adapter | DriftRefreshProvider, DriverAdapterBoundary | verified | implemented_in_reference_impl | Prevents silent orphan leak. |
| Partial-realize rollback | `src/draft/technical-proofs/partial-realize-rollback-contract` | HOBO-376 | SRE operator | Created-but-not-in-state is recorded | Safety/recovery | Driver adapter, EventStore | DriverAdapterBoundary, EventStoreActorHost | verified | implemented_in_reference_impl | Orphan recorded before completion. |
| Dispatcher reservation hardening | `src/draft/technical-proofs/dispatcher-reservation-hardening-contract` | HOBO-379 | SRE operator | Concurrent spend rejects on CAS | Safety/recovery | Objective ledger | ObjectiveLedger | verified | implemented_in_reference_impl | Determinism plus reservation safety. |
| DeploymentView saga graph | `src/draft/technical-proofs/deployment-view-saga-graph-contract` | HOBO-382 | SRE operator | Projection reconstructs choreography | Safety/recovery | DeploymentView projection | DeploymentViewProjection | verified | implemented_in_reference_impl | Read-model only, no dashboard; refreshed for validated envelope and input-boundary hardening. |

## Cascade absorptions

| Referenced proof | Change | Effect on this rollup |
|---|---|---|
| `src/draft/technical-proofs/delta-set-apply-reconcile-contract` | latest validated leaf hardening | Delta/Set reconciliation simulation and Pact evidence unchanged. |
| `src/draft/technical-proofs/deployment-view-saga-graph-contract` | latest validated leaf hardening | DeploymentView saga projection simulation and Pact evidence unchanged. |
| `src/draft/technical-proofs/deployment-plan-ir-contract` | typed parse boundary accepts `DeploymentPlan \| JsonValue`; consumers resolve shipped declarations | DAG planning simulation, features, and Pact evidence unchanged. |

| `src/draft/technical-proofs/region-objective-ranking-contract` | latest validated leaf hardening | Region-objective ranking and deterministic placement evidence unchanged. |

## Cascade absorptions (83d9b5c92)

| Referenced proof | Change | Effect on this rollup |
|---|---|---|
| `src/draft/technical-proofs/self-host-bootstrap-saga-contract` | final validated leaf hardening | Planner and orchestration evidence unchanged. |

## Cascade absorptions (explanatory comment removal)

| Referenced proof | Change | Effect on this rollup |
|---|---|---|
| `src/draft/technical-proofs/adopt-in-place-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/author-time-capability-feedback-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/camp-mapping-sugar-compiler` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/capability-negotiation-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/control-plane-event-schema-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/delta-set-apply-reconcile-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/deployment-plan-ir-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/deployment-view-saga-graph-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/dispatcher-maximize-credits-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/drift-detection-loop-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/driver-dispatch-routing-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/matching-engine-skeleton-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/matching-specificity-vectors` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/planner-dag-skeleton-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/provider-port-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/region-objective-ranking-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/resource-definition-driver-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/resourceactor-reconcile-loop-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/self-host-bootstrap-ordering-spike` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/self-host-bootstrap-saga-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
