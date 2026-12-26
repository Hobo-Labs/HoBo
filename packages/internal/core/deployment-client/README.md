# `@hobo/deployment-client`

The client side of a deployment: it keeps the local Yard session, plans a
Bindle, and runs `up`, `down`, delivery and teardown against a Yard runtime
built from `@hobo/control-plane` and, for continuous delivery, `@hobo/cd-core`.
`@hobo/commands` uses it for `hobo plan`, `hobo up`, `hobo down`, `hobo build`
and `hobo login`.

## Exports

- `createYardClient(runtime)` returns a `YardClient` with `plan`, `preview`, `planAuthoritatively`, `up`, `down`, `deliver`, `teardown`, `teardownRecorded` and `deliveredResources`. A `YardRuntime` supplies the event store, actor host, executor, broker, planner registry and a `YardDeployment` of kind `cloud` or `cd`, plus optional hosting budget and plan-binding authorities. Both kinds record the account that first deploys as the deployment's holder, with the session's `issuer` when it has one. `up` throws `UnauthorizedCommandError` for any other account, and `down` answers it as if nothing were deployed. An anonymous deployment that nobody has claimed is the exception: any account in its tenant can take it down. On the `cd` kind, the first signed-in account in the tenant to run a valid `up` over it takes it over, and a claim is recorded.
- A `YardRuntime` of kind `cloud` with a `tenantQuota` (for example `createPostgresTenantQuotaAuthority` from `@hobo/economics-broker`) limits how many deployments a tenant holds. An `up` past the limit returns `rejected` with a `quota.*` remediation and provisions nothing; a `down` that finishes returns the unit. If the unit cannot be returned, `down` fails and can be run again. The quota does not apply to the CD lane or to budgeted hosting.
- Every lane checks the release record of a public application before a new deployment, as [`@hobo/control-plane`](../control-plane/README.md) describes. An `up` that is not admitted returns `rejected` with one `release.*` remediation for each reason. On the CD lane, `--to` checks the declaration the selected build recorded and refuses a build without one, and the providers come from the plan with the Camp's own config (`campConfig`). A `down` is never checked. A successful teardown frees only the admission it started with. On CD the desired Set must still match the teardown receipt and no promotion may still apply. Reject any waiting promotion, then run `down` again. `up --rollback` returns an existing deployment to its previous Set, so it is not checked either. Promotions that do not go through this client, such as `hobo cd` pipelines, are not checked.
- A `YardRuntime` with `catalogs` (from `openCatalogAuthority` in `@hobo/control-plane/catalogs`) applies the catalogs of the project's or the session's organizations. `up` on the `cloud` kind, `preview` and `planHostingAuthoritatively` then reject a provider that the organization does not allow, with the owner's reason. A release refusal on either kind includes that reason too. `down` plans without refusals and keeps each resource on the provider it runs on. If the authority cannot tell which private definition a resource runs on, `down` removes nothing, returns `needs-human` with the reason, and lists the resources in `unverifiedResources`. `plan` takes no session, so it does not read a catalog; use `preview` to show a person what `up` would do. For a deployment that belongs to another account, `preview` answers like `plan`, so it reveals nothing about it. On the `cd` kind, `up` plans in `@hobo/cd-core`, which needs the authority too.
- `planHostingAuthoritatively(runtime, bindle, options)` plans with the same budget and binding authorities used for admission, without running provider effects.
- `createFixtureSession`, `persistSession(dir, session)` and `loadSession(dir)` create and store a `YardSession` in the project session file named by `SESSION_FILE`; `DEFAULT_TENANT` and `ANONYMOUS_SUBJECT` are the defaults for a session opened without them. A session from a hosted sign-in can name its `issuer`, because a subject is unique only within one issuer. A fixture session has none, and `loadSession` returns `null` for a session file whose `issuer` is not a non-empty string.
- `sessionScope(session)` returns the tenant, account and, when the session names an `issuer`, the identity that every ownership check in `@hobo/control-plane` takes.
- `hasHostingCustody(history)` reports whether a deployment journal holds a hosting budget reservation or a budgeted request, and throws `HOBO_HOSTING_EVIDENCE_INVALID` when the original request config is missing.
- `down` and `teardown` accept `recoveryEvidence`. A teardown that finds a live stateful resource without evidence returns `needs-human` with `missingRecoveryEvidence`, and nothing is promoted or destroyed. On the CD lane the evidence is recorded before the promotion, and each attempt must state it again until a teardown Set is current. The Set is read again just before the promotion, but the promotion request cannot name the Set it expects, so an `up` in that short window can still slip a new Set under the teardown. A converged Set needs it for its inventory, including resources the plan no longer declares. If the Set has not converged, the inventory is not trusted and every stateful resource any Set of the Camp declared needs evidence. The hosting lane keeps its own retention approval and ignores this option.
- `teardownRecorded(options)` tears a deployment down without its Bindle, for a host such as the console that has only the journal. The `cloud` lane destroys every resource the journal still records, through the same checks as `teardown`. When a catalog is configured, removal uses the recorded plan even if the provider is now blocked. If the catalog cannot identify the private definition used for provisioning, removal stops before destroying anything. If the journal advances between selecting the recorded plan and admitting the teardown, the caller receives `needs-human` and must review the current deployment before retrying. The `cd` lane reads the Camp's current Set, as `teardown` does. A deployment the session may not access throws `UnauthorizedCommandError`, so nothing hidden is reported as destroyed. Budgeted hosting returns `needs-human`, because its cleanup quote needs the Bindle, and so does a deployment whose earlier change is unfinished. `progress` says what to run in the project.
- `deliveredResources(options)` lists what the `cd` lane's Camp holds for a deployment and which of it needs recovery evidence before a teardown. The `cloud` lane returns an empty list, because its journal records the resources.
- `DELIVERY_REFUSAL` lists the typed delivery refusal codes; `DELIVERY_METRIC` names the metrics `up` and `down` emit.
- `BUILD_FILE`, `DECLARATION_MEDIA_TYPE`, `DECLARATION_ARTIFACT`, `ANONYMOUS_LABEL` and `DELIVERY_MAX_PASSES` are the delivery constants.
- `campIdOf(value)` brands a string as a `CampId`.
- A destroy or apply whose result is unknown holds the deployment. On the `cloud` lane, `down` and `teardown` ask the optional `YardRuntime.outcomeRecovery` port what happened before they continue. `observe` proposes an outcome; it is recorded through `resolveResourceReconciliation` only when `authorize`, `verifyOutcome` and `verifyFinancial` all accept it. A verified destroy finishes the teardown, and a verified no-effect lets the destroy run again. Without the port, or when a check refuses, the hold stays and `progress` carries a `resource.OutcomeUnverified` entry saying why. The `hobo` CLI supplies no port, so there the Yard's operator must record the outcome.
- Types for sessions, plans (`PlanRendered`), results (`UpResult`, `DownResult`), progress events, delivery options and receipts.
- `@hobo/deployment-client/testing/cd-delivery-fakes` exports `createFakeDelivery`, in-process fakes of the CD ports `up`, `down` and `build` use. The ledger is idempotent per content id, promotions are idempotent per key, the reconciler converges through the real orchestrator, and every event lands on the runtime journal under its `CD_EVENTS` name, so a test can assert `build.Recorded`, `set.Created`, `deployment.Converged` in order.
- `@hobo/deployment-client/testing/hosting-fixture` exports `hostingFixture`, a Yard runtime with hosting budget and plan-binding authorities, and its `manifest` and `session`.
- `test/cd-delivery-fakes.ts` and `test/support/hosting-fixture.ts` re-export both entries for tests in other packages that still import them by relative path.

The fixture session request is modelled in
`data-models/fixture_session_request.proto` and
`data-models/fixture_session_request.cue`, and pinned by
`contracts/boundary.pact.json`.

## Scripts

- `build` compiles with `tsrs`; `typecheck` uses `tsconfig.oracles.json`.
- `test` runs Vitest; `pretest` ensures workspace dependencies are built.
- `test:oracles` runs the oracle check for `src/hosting-custody.ts` with `vitest.oracle.config.ts`,
  which resolves `@hobo/policy`, and the SQLite event store `@hobo/patterns` depends on, from the
  manifests that declare them, found with `repoPath` from `@hobo/repo-root`.
- `lint` runs the repository Biome lint on this package.

## Related

- [`@hobo/control-plane`](../control-plane/README.md) provides the gateway, planner and orchestrator.
- [`@hobo/cd-core`](../../cd/core/README.md) provides the delivery ports.
- [`@hobo/bindles`](../bindles/README.md) defines the manifest being deployed.
- [`@hobo/cli-shell`](../cli-shell/README.md) provides `CliError`.
- [`@hobo/commands`](../commands/README.md) calls this client.

Its Vitest configs import the shared settings from the root `vitest.config.ts`
or `vitest.core.config.ts`, never from the repository's `scripts/` through `../`.

## Testing

The package `typecheck` covers every file under `test/`.
