# POC Rollup Ledger

| POC | Source | Related Linear | Persona | BDD scenario | Vertical slice | Service boundaries | Pact contracts | Reference impl status | Disposition | Notes |
|---|---|---|---|---|---|---|---|---|---|---|
| Monorepo skeleton | `src/draft/technical-proofs/hobo-monorepo-skeleton-contract` | HOBO-1 | Platform engineer | Bootstrap a package skeleton with boundary lint | workspace-contract | WorkspaceSkeletonBoundary | workspace-skeleton-boundary | verified | promoted_to_production | Promoted by S0-01 (HOBO-578) to `packages/*` + `scripts/check-package-boundaries.mts` |
| Core contract | `src/draft/technical-proofs/hobo-core-contract` | HOBO-2 | Provider author | Compile against shared core and event boundary contracts | contract-surface | CoreContractBoundary | core-contract-boundary | verified | promoted_to_production | Promoted by S0-03 (HOBO-580) to `packages/core/` (`@hobo/core`); draft POC retained at `src/draft/projects/s0-03-hobo-core/` |
| WIT toolchain | `src/draft/technical-proofs/hobo-wit-toolchain-contract` | HOBO-3 | Provider author | Validate hobo:sdk WIT package and generator lock | contract-surface | WitToolchainBoundary | wit-toolchain-boundary | verified | implemented_in_reference_impl | Parses package/world and validates jco lock |
| Componentize contract | `src/draft/technical-proofs/hobo-componentize-contract` | HOBO-4 | Application developer | Build deterministic hello-bindle component | artifact-build | ComponentizeBuildBoundary | componentize-build-boundary | verified | implemented_in_reference_impl | Uses local fixture, no live toolchain |
| Conformance harness | `src/draft/technical-proofs/hobo-conformance` POC family | HOBO-5 | Maintainer | Require conformance evidence before adapter trust | ci-conformance | CiFabricBoundary, HardeningTraceabilityBoundary | ci-fabric-boundary; hardening-traceability-boundary | verified | implemented_in_reference_impl | Reference expresses conformance as a required gate, not full engine breadth |
| CI fabric OIDC E2E | `src/draft/technical-proofs/ci-fabric-oidc-e2e-contract` | HOBO-6 | Maintainer | Run PR gates and hello-bindle E2E without stored secrets | ci-conformance | CiFabricBoundary | ci-fabric-boundary | verified | implemented_in_reference_impl | Mocked GitHub/OIDC/sandbox/teardown |
| Signed artifact publish/install | `src/draft/technical-proofs/signed-artifact-publish-install-contract` | HOBO-7 | SecOps reviewer | Verify signed artifacts before Matching visibility | trust-gate | ArtifactTrustBoundary | artifact-trust-boundary | verified | implemented_in_reference_impl | Signed artifact eligible, not auto-selected |
| CLI verb hardening | `docs/design/cli-spec.md`; `docs/design/traceability.md` | HOBO-8 | Design maintainer | Keep canonical command docs aligned | hardening-traceability | HardeningTraceabilityBoundary | hardening-traceability-boundary | verified | implemented_in_reference_impl | Docs evidence only |
| SDK API hardening | `docs/design/sdk-contracts.md`; `docs/design/traceability.md` | HOBO-9 | Design maintainer | Keep public SDK/API docs aligned | hardening-traceability | HardeningTraceabilityBoundary | hardening-traceability-boundary | verified | implemented_in_reference_impl | Docs evidence only |
| Glossary/namespace hardening | `docs/design/package-namespaces.md`; `docs/design/traceability.md` | HOBO-10 | Design maintainer | Keep package and terminology references aligned | hardening-traceability | HardeningTraceabilityBoundary | hardening-traceability-boundary | verified | implemented_in_reference_impl | Reads docs instead of integrating SDK namespace POC |
| ADR traceability audit | `docs/design/traceability.md` | HOBO-11 | Design maintainer | Prove PLAN-10 and ADR coverage remains anchored | hardening-traceability | HardeningTraceabilityBoundary | hardening-traceability-boundary | verified | implemented_in_reference_impl | Aggregate docs updated with this reference implementation |
| SDK aggregate WIT | `src/draft/technical-proofs/hobo-sdk-aggregate-wit-contract` | HOBO-16 | Provider author | Validate aggregate idiom parity | contract-surface | None | None | not_started | out_of_scope_for_this_epic | Belongs to WIT Runtime/SDK rollup |
| Component-host conformance | `src/draft/technical-proofs/component-host-conformance-suite` | HOBO-29 | Maintainer | Certify host adapters | ci-conformance | None | None | not_started | out_of_scope_for_this_epic | Belongs to WIT Runtime rollup; latest technical-proof change reconciled without changing this epic's out-of-scope disposition. |
| SLSA provenance certification | `src/draft/technical-proofs/slsa-provenance-certification-contract` | HOBO-312 | SecOps reviewer | Certify generated artifacts | trust-gate | None | None | not_started | out_of_scope_for_this_epic | Belongs to Generation rollup; HOBO-7 is the Foundations trust input |
| Package namespace map POC | `src/draft/technical-proofs/hobo-package-namespace-map` | HOBO-58 | Design maintainer | Keep import ownership aligned | hardening-traceability | None | None | not_started | out_of_scope_for_this_epic | Not integrated to avoid SDK epic scope bleed |

## Cascade absorptions (83d9b5c92)

| Referenced proof | Change | Effect on this rollup |
|---|---|---|
| `src/draft/technical-proofs/slsa-provenance-certification-contract` | final validated leaf hardening | Build provenance and conformance evidence unchanged. |
| `src/draft/technical-proofs/hobo-wit-toolchain-contract` | generator tests get a 30 s timeout (CI runner load) | WIT toolchain evidence unchanged. |

## Cascade absorptions (explanatory comment removal)

| Referenced proof | Change | Effect on this rollup |
|---|---|---|
| `src/draft/technical-proofs/component-host-conformance-suite` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/hobo-componentize-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/hobo-core-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/hobo-wit-toolchain-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/signed-artifact-publish-install-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/slsa-provenance-certification-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
