# `@hobo/control-plane-integration`

A private, test-only workspace that exercises `@hobo/control-plane` across
package boundaries. Its Vitest suites run the planner, registry, gateway,
orchestrator and projections against `@hobo/runtime-local` event stores,
the Cloudflare provider from `@hobo/cloud-cloudflare` and the control-plane
test fixtures. It publishes nothing and no package imports it;
`@hobo/manifest-declaration` and `@hobo/manifest-round-trip` read some of its
test files as fixture inputs.

## Contents

- `src/contract.ts` exports `contract`, the single interaction from `contracts/boundary.pact.json` (consumer `@hobo/control-plane-integration`, provider `@hobo/control-plane`), which `test/availability-routing.test.ts` replays.
- `test/control-plane-boundaries.test.ts` checks consumer contracts for the manifest collector, resource catalog, capability registry, actor host, deployment set store, projections, saga orchestrator, credential audit and executor sandbox.
- `test/planner.test.ts`, `test/placement.test.ts` and `test/plan-binding-authority.test.ts` cover plan DAGs, placement selectors and Yard binding authority.
- `test/registry.test.ts` and `test/availability-routing.test.ts` cover the provider registry and routing around unavailable providers.
- `test/gateway.test.ts`, `test/orchestrator.test.ts`, `test/recovery.test.ts` and `test/pending-operations.test.ts` cover deploy commands, orchestration, crash resume, compensation and uncertain provider effects.
- `test/desired-state.test.ts`, `test/deployment-transition.test.ts`, `test/operation-generation.test.ts`, `test/hosting-transition.test.ts` and `test/hosting-budget-gateway.test.ts` cover desired state, deployment modes and budgeted hosting transitions.
- `test/teardown-contract.test.ts` is the teardown contract: evidence gate, dependency drain, known-absent, interrupted, ambiguous, residual and re-provisioned resources, and the refusal that hands the work to a person. It uses fixture providers, so it does not prove a hosted backup, restore or destroy.
- `test/tenant-lifecycle-live.test.ts` runs a tenant's export, closure and erasure on PostgreSQL, with the journal and the key store in separate databases. The composed recovery service takes a backup and restores it, and the erased tenant stays erased while another tenant's data survives. No deployed host runs that service.
- `test/tenant-quota-live.test.ts` runs the Gateway and the Orchestrator of two hosts on PostgreSQL, with the deployment quota and the shared journal in separate databases. Both hosts run in one process and share an in-memory actor host. Both live suites are skipped without `HOBO_TEST_POSTGRES_URL`, which must name a disposable PostgreSQL server whose user can create databases.
- `test/credential-audit.test.ts` and `test/topology-view.test.ts` cover the credential audit and topology projections.
- The suites read the control-plane fixtures, pacts and `cloud.cue` through `repoPath` from [`@hobo/repo-root`](../repo-root), and `test/planner.test.ts` vets `#MatchDecided` (encoded with `MatchDecidedSchema` from the `@hobo/control-plane` export) with its `cueBinary()` (the pinned cue v0.18.0; the test fails when that cue is missing).
- `data-models/routing_failover.proto` and `data-models/routing_failover.cue` model the routing failover scenario: the unavailable providers and the chosen provider ID.

## Scripts

- `test` runs Vitest with the repository `vitest.config.ts`; `pretest` ensures workspace dependencies are built.
- `typecheck` checks `src` and `test` with `tsrs --noEmit`; the root `pnpm run typecheck` and the CI build lanes run it through Turborepo.
- `lint` runs the repository Biome lint on this workspace.

## Related

- [`@hobo/control-plane`](../../packages/internal/core/control-plane/README.md) is the package under test.
- [`@hobo/runtime-local`](../../packages/internal/runtime/local/README.md) provides the event store.
- [`@hobo/cloud-cloudflare`](../../packages/internal/providers/cloud/cloudflare/README.md) provides the registered provider.
- [`@hobo/manifest-profiles`](../../packages/internal/manifest/profiles/README.md) provides the capability profiles used by `test/plan-binding-authority.test.ts`.
- [`@hobo/manifest-round-trip`](../manifest-round-trip/README.md) reads some of these tests as inputs.
