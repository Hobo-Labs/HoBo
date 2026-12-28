# @hobo/testing-conformance

Production package for [HOBO-585](https://linear.app/quickdeploy-ai/issue/HOBO-585) /
[S0-08](https://linear.app/quickdeploy-ai/issue/HOBO-585/s0-08-hoboconformance-port-suite-harness-core-with-golden-ir-capture).
It promotes the [HOBO-5](https://linear.app/quickdeploy-ai/issue/HOBO-5) proof semantics into a
typed, event-sourced port-suite harness under `packages/internal/testing/conformance/`.

Run the package lint with `pnpm --filter @hobo/testing-conformance lint`.

The boundary classifier assigns `apps/ci/cli` to application layer 3, alongside
`apps/ci` and `apps/ci/platform`. Register nested projects before adding their
workspace manifests so dependency checks can resolve the new edges.

## Cloud provider suites

`@hobo/testing-conformance/cloud` exports the shared suites that cloud provider packages run in their own tests: `testStack`, the Yard event fold, resolver, default-Yard and cloud-declaration suites, and `describeRedaction`, which checks that a provider redactor is the shared one: it redacts long token runs and short secrets, flattens control characters and keeps the 400-character limit. A provider imports them by package name; the files under `test/` with the same names re-export them for this package's own tests.

## Requirements Source

- Golden-IR equivalence + replay (ADR-0072)
- SDK semantics annex lane (ADR-0093)

## Public API

- `createConformanceSuite(definition)` — parse-don't-validate suite boundary
- `createAdapterRegistry()` — adapter registration
- `createConformanceSuiteRegistry(descriptors?)` — suite descriptor registry
- `runConformanceSuite(definition, adapter, options?)` — event-logged runner
- `evaluateSdkParity(input)` — SDK parity report boundary
- `firstDiff(expected, actual)` — JSON-path first difference; a key present on
  only one side (including a `null`-valued key) differs at the enclosing object
- `runDeliveryRecordsConformance(subject, module)` — delivery-as-code checks
  (`hobo.cd.delivery-records/v1`). A pipeline that repeats a node name fails
  `nodeNamesAreUnique` and every graph assertion, because its upstream graph
  is ambiguous; no node is silently dropped from the closure.
- The provider-lifecycle suite sorts resource ids and canonical JSON keys with
  `compareCodeUnits` from `@hobo/core/order`.
- `runEventStoreConformance(createStore)` — Camp EventStore durability assertions
  (`hobo.camp-eventstore-runtime-port/v1`). An implementation verifies itself
  by running the suite from its own tests: `@hobo/runtime-local` runs this
  suite and the Queue + Clock, runtime-port, capability enforcement and
  runtime-authoring suites from its `test/conformance/`, `test/capability/`
  and `test/authoring/` folders. This package never imports an implementation it
  certifies, because those implementations depend on it.
  `createStore` is a `CreateRuntimeLocalEventStore`, which returns a
  `RuntimeLocalEventStoreLike`; both types are exported for other harnesses.
  `pagedReadAll` checks `readAll` past one page of 1,000 events: a full read by
  tenant and by stream, a resumed read, an exact page, and refusal of a larger
  one. `provesPagedReadAll(createStore)` runs that check alone, for a store
  that does not implement `fold`.
- `@hobo/testing-conformance/runtime-authoring` registers Vitest cases that run
  `@hobo/runtime-core` authoring APIs against a runtime's own ports, for the
  runtime to call from its own tests inside a `describe`.
  `actorHostSuite(createHost)` checks the `ActorHost` port itself: one live
  lease per key until its deadline, a fence that rises on every grant, ordered
  replay for every handle of a key, and refusal of released, expired,
  superseded and other keys' leases without a state change.
  `actorHostReopenSuite(open)` is for hosts that keep state on disk: events,
  an unexpired lease and the fence survive closing and reopening the host.
  A host that holds its state in memory cannot run it.
  `distributedActorHostSuite(open, { timeoutMs, crashBackend })` checks a lease
  and its journal from separate operating-system processes. Two processes race
  for the same leases and one wins each; an expired lease moves to the other
  process and the first is fenced; and a process killed with SIGKILL during a
  run of 400 writes leaves every acknowledged event, in order, for its
  successor. `crashBackend` must kill and restart the storage or engine behind
  the hosts. When it is given, the suite also requires events, the lease and its
  fence to survive that. `leaseTtlMs` is the real lease length, because the
  suite waits for leases to expire. `@hobo/testing-conformance/actor-process`
  has the two ends of a worker: `serveActorProcess(driver)` runs in the worker's
  module and `startActorProcess(command)` starts and kills it. SIGKILL ends a
  process, not the machine: the suite does not test power loss.
  `streamFencingSuite(openStore)` checks an event stream on disk: a stale
  revision writes none of its batch, a fenced stream refuses unfenced and
  superseded writers while other streams stay open, and order, revisions and
  fences survive a reopen. It applies to a `DurableEventStore` and to an
  adapter's own journal behind the small `FencedStreamStore` port.
  `actorSingleWriterSuite(createHost)` checks that `activateActor` denies a
  contended activation, rejects a superseded writer's append after the lease
  expires, and serializes asynchronous updates; `createHost({ leaseTtlMs })`
  returns the `ActorHost` and a function that advances its clock.
  `workflowJournalReopenSuite(openStore)` checks that workflows keep parent
  provenance, concurrent step order, lost-response event metadata, nested
  parent results, sleep deadlines and nested replay after the store is closed
  and reopened; `openStore(dataDir)` opens the same durable store each time it
  is given the same directory.
- `runDurableMessagingConformance(createHarness)` — bounded checks for group
  isolation, retry receipts, competing leases, expiry-driven DLQ, compaction,
  audit retention and tenant isolation. The factory receives the case name so
  capacity and audit-retention cases can select small, bounded limits. Each
  case must use a fresh instance. The harness must restart the provider, reopen
  its persisted state, control time, inject faults at the specified points and
  provide independently authenticated clients and concurrency barriers.
  The delayed-response test waits for the provider call to start before
  advancing the case timer. A late success must not trigger another mutation.
  The report marks restart, store identity, clock, fault placement, tenant
  identity, barrier, authority transition and old-owner fence provenance as
  `unverified`: caller-supplied callbacks cannot authenticate their own
  execution. Pagination uses the observed retention floor; when too few events
  remain to exercise pagination, that case is unverified rather than a failure.
  A separately controlled runner must
  establish these facts before treating passing cases as provider evidence.
  In particular, a no-op restart over an in-memory map can pass the behavioral
  restart case and does not establish durability. The runner bounds and
  snapshots structured provider receipts, deliveries and audit pages before
  checking their meaning. Malformed responses remain unknown; explicit
  assertions report well-formed contradictions as failures. The suite does not
  validate transport parsing or prove the host's transaction and fencing
  assumptions.
  Each case has an in-process deadline covering creation, calls, barriers and
  close. A timeout, failed creation or failed teardown reports unknown; a
  behavioral failure also stops the run because a sibling call may be in
  flight. All later cases remain unrun. A selected single-case diagnostic is
  identified in the report and is not a full suite. The timer
  cannot stop provider effects or a blocked event loop, and checking unknown
  envelopes requires enumerating their own keys. JavaScript promise resolution
  may also read a returned object's or proxy's `then` property before the runner
  receives it.
  An independent host must bound process time and memory, terminate and fence
  the old execution, and establish durable outcomes before starting any
  replacement run.

### `@hobo/testing-conformance/anonymous` — the anonymous/claimable dimension

- `BOOTSTRAP_CONFORMANCE_SUITE`, `CLAIM_CONFORMANCE_SUITE`,
  `BINDING_CONFORMANCE_SUITE`, `MIGRATION_CONFORMANCE_SUITE` — the four suite
  definitions, each a frozen case table plus its parser and its pure judge
- `runAnonymousSuite(definition, executor, options?)` — run one suite
- `runAnonymousConformance(ports, options?)` — run all four from one set of ports
- `ANONYMOUS_SUITE_DESCRIPTORS`, `createAnonymousSuiteRegistry()`
- `describeAnonymousSuite`, `aggregateChecks`, `worst`, and the shared parse
  helpers (`requireRecord`, `requireInstant`, `requireMember`, …)
- `BOOTSTRAP_CHECKS`, `CLAIM_CHECKS`, `BINDING_CHECKS`, `MIGRATION_CHECKS` —
  the stable check keys evidence is keyed by
- `UnsupportedCheckError` — what an executor throws for a capability the
  provider genuinely does not offer, so the case records `unknown` rather than
  a false failure
- `AnonymousConformanceError` — a parse refusal at the executor boundary

### `@hobo/testing-conformance/live` — the guarded live lane

- `parseLiveRunGrant(input)` / `liveRunRefusalFor(input)` / `LiveRunRefusedError`
- `LIVE_ENV_KEYS`, `CI_ENV_KEYS`, `LIVE_REFUSAL_CODES`
- `runLiveAnonymousConformance(options)` — provision, run, always clean up, emit
- `runLiveConformanceCli(options)` — the operator command, injectable end to end
- `emitAnonymousTrustEvidence(input)`, `assertSanitized`, `assertNoUpgradedUnknowns`
- `standardTrustChecksFrom`, `checksFromReports`, `evidenceIsFullyPassing`
- `conformanceOutcomeFromArtifact`, `selectionEvidenceFacts` — the two bridges
  into `selectCapabilityImplementation`
- `DEFAULT_EVIDENCE_FRESHNESS_WINDOW_MS` (30 days),
  `MAXIMUM_EVIDENCE_FRESHNESS_WINDOW_MS` (90 days), `CLEANUP_CHECK`

## The anonymous/claimable dimension

A catalog entry that says `anonymous-claimable` is a marketing string until
something exercises it. These four suites are what a Resource Definition's
`conformanceRef` points at.

**Bootstrap** — the advertised bootstrap class is the class the provider
actually performs; consent is recorded strictly before the effectful
provisioning call; a proof-of-work path terminates inside its declared ceiling;
the lease expiry is parsed out of the provider's own response rather than a
local timer we invented; and a resource kind nobody allowlisted is refused
fail-closed instead of quietly provisioned.

**Claim / ownership** — a provider callback alone leaves the item *observed*,
never *completed*; independent verification is what completes it; completion
additionally requires the mandatory post-claim obligations (binding rotation and
bootstrap-authority revocation); and a credential that worked before the claim
no longer works against the claimed resource.

**Binding** — the produced binding round-trips through `parseCapabilityBinding`,
endpoints are addresses rather than credentials, credentials are references
rather than material, rotation preserves the logical resource identity, and an
expired binding behaves the way the product declared it would.

**Migration** — export produces an integrity digest, import verifies that digest
at a *different* destination, cutover happens only after that verification, and
a failed import leaves the source intact and uncut-over.

### Suites are data; effects are ports

A case is a frozen record — an id, the check it decides, a title, the request to
send, and the expectation to judge against. It contains no behavior. The suite
supplies two pure functions beside the table: a parser that turns the executor's
raw answer into a parsed derived type, and a judge that maps that derived type
to `pass | fail | unknown`.

Everything effectful is an injected port: the executor itself, plus (in the live
lane) the clock, the run-id source, provisioning, cleanup, and signing. No suite
definition reads a clock, the environment, the filesystem, the network, or a
random source, which is why the default lane runs offline and returns byte-identical
reports on every run.

Two aggregation rules make the resulting evidence worth something:

- **A case that did not run is `unknown`.** Filtering it out, an executor
  throwing `UnsupportedCheckError`, and a check with no cases at all all collapse
  to `unknown` — never to `pass`.
- **Aggregation is worst-wins.** One failing case sinks its check; one unknown
  case downgrades an otherwise-passing check. There is no averaging and no
  "mostly passed".

## Parse, don't validate

Every value that crosses a boundary here is parsed once into a derived type and
never re-checked downstream:

| Boundary | Parser | Parsed / derived type |
|---|---|---|
| executor answer → judge | `parseBootstrapAttemptOutcome`, `parseClaimStepOutcome`, `parseBindingProbeOutcome`, `parseMigrationStepOutcome` | `BootstrapAttemptOutcome`, `ClaimStepOutcome`, `BindingProbeOutcome`, `MigrationStepOutcome` |
| operator environment → live run | `parseLiveRunGrant` | `LiveRunGrant` |
| suite reports → trust evidence | `emitAnonymousTrustEvidence` (via `parseTrustEvidence`) | `AnonymousTrustEvidenceArtifact` |

A judge only ever sees a parsed outcome, so it contains no defensive checks; an
unparseable answer is already a recorded `fail` with a failure code by the time
the judge would have run. `parseLiveRunGrant` has no partially-permitted state,
because a caller holding a half-checked grant is a caller who provisions on the
half that passed.

The scratch stack and the CD kit build canonical JSON on null-prototype
records, so a parsed or `Map` key named `__proto__` is compared and scanned
for secrets as data.

## Event architecture

The harness is event-sourced rather than assertion-sourced. `runConformanceSuite`
accepts a run **command** — a suite definition plus an adapter and a seed — and
appends a `ConformanceRunEvent` log (`conformance.RunStarted`,
`conformance.CaseChecked`, `conformance.RunCompleted`). The report is a
**projection** over that log (`projectPortSuiteReport`), not a value accumulated
during execution, so replaying the same events reproduces the same report.

The anonymous dimension follows the same shape. `runAnonymousSuite` folds the
per-case results into an `AnonymousConformanceReport`, which is the
**materialized view** the rest of the platform reads: a stable, sorted check map
plus the case-level detail behind it. `runLiveAnonymousConformance` produces a
`LiveConformanceResult` holding the reports, the cleanup outcome, and the
evidence artifact.

The signed artifact is the **snapshot**: a point-in-time, digested, expiring
summary of a run that is safe to persist and to hand to a party who was not
there. Snapshots land in the platform's evidence **read store** through a
Resource Definition's `trustEvidenceRef` and per-profile `conformanceRef`;
`selectCapabilityImplementation` reads only that snapshot, never the live suites.
The claim lifecycle itself belongs to the `@hobo/claims` **actor**, which owns
the guest-lease and claim-bundle state machine and whose durable log lives in the
platform **event store**; this package's claim suite asserts that a provider's
behavior matches the transitions that actor will accept, and deliberately owns no
claim state of its own.

## The live lane

Everything past `parseLiveRunGrant` spends somebody's money and creates real
resources in somebody's account, so the default answer is no and every yes has
to be spelled out.

```bash
export HOBO_CONFORMANCE_LIVE=1
export HOBO_CONFORMANCE_LIVE_PROVIDERS=neon,cloudflare-workers
export HOBO_CONFORMANCE_LIVE_CREDENTIAL_REF=hobo-secret://acme/live-conformance/neon
export HOBO_CONFORMANCE_LIVE_PROVIDER_DOCS_CHECKED_AT=2026-08-01
export HOBO_CONFORMANCE_LIVE_MAX_RESOURCES=4          # optional, 1-16, default 4
export HOBO_CONFORMANCE_LIVE_RUN_TAG=acme-audit-aug   # optional, else generated

pnpm --filter @hobo/testing-conformance run conformance:live -- \
  --provider neon \
  --adapter ./adapters/neon-live-adapter.ts \
  --out evidence/neon-2026-08-01.json
```

Installed, the same entry is `hobo-conformance-live --provider … --adapter …`.
`--freshness-days <n>` narrows the evidence window; `--help` prints the gates.

### Guard rails

| Guard | Refusal code |
|---|---|
| lane off by default | `LIVE_LANE_DISABLED` |
| provider not named in the per-provider allowlist | `LIVE_LANE_PROVIDER_NOT_ENABLED` |
| no credential supplied | `LIVE_LANE_CREDENTIAL_MISSING` |
| credential supplied as material instead of a locator | `LIVE_LANE_CREDENTIAL_NOT_A_REFERENCE` |
| any CI variable set (`CI`, `GITHUB_ACTIONS`, `TF_BUILD`, …) | `LIVE_LANE_REFUSED_IN_CI` |
| resource budget missing, non-integer, or above 16 | `LIVE_LANE_RESOURCE_BUDGET_INVALID` |
| no date a human read the provider's docs | `LIVE_LANE_PROVIDER_DOCS_DATE_MISSING` |
| malformed run tag or provider id | `LIVE_LANE_RUN_TAG_INVALID`, `LIVE_LANE_PROVIDER_ID_INVALID` |

Every refusal carries the exact variable to set: a guard nobody can act on gets
bypassed. The CI refusal has no override, because "we needed it green in CI" is
precisely how a lane that spends money ends up scheduled.

An adapter that lists `resourceKinds` is asked for those kinds. A bootstrap case
that names an allowlisted kind the product does not have, such as a database for
a static site, asks for the product's own kind instead. The case that must be
refused keeps its unlisted kind.

Beyond the gate: every resource carries the run's unique tag, the count is capped
by the grant, cleanup runs unconditionally — a run that failed is the run most
likely to have left something billable behind — and a handle carrying another
run's tag is refused rather than destroyed. A failed cleanup is recorded as a
failing `lifecycle.cleanup` check and a non-zero exit, never swallowed.

The credential never enters the process as material: only a `SecretRef` locator
does, and only `redactSecretRef` output is ever printed. Before an artifact is
returned, `assertSanitized` scans its serialization for credential-shaped
material and *refuses* rather than redacting — if material got that far, the
adapter has a leak that quietly redacting one artifact would hide.

## Evidence lifecycle

1. **Taken.** The adapter states which realization kinds it used and whether a
   sponsor paid (`realizations`, `sponsorBacked`): `evaluateTrust` refuses
   evidence that leaves either out. A live run emits a `TrustEvidence` body
   (signed via the injected signer, digested by `@hobo/manifest-trust`) wrapped
   in an artifact whose provenance carries the adapter version, the
   product-definition digest, the date a human checked the provider docs, the
   run tag, the signer id, and the suite ids.
2. **Never improved.** `assertNoUpgradedUnknowns` re-derives the truth from the
   reports and refuses to emit if any check reads better in the artifact than it
   did in the run. A skipped case cannot become a passing artifact — including
   through `additionalChecks`.
3. **Excused only when it cannot run.** An adapter passes on the checks its
   product definition lists in `inapplicableChecks`. The run still asks the
   adapter every case. It refuses to emit (`EVIDENCE_EXCUSES_APPLICABLE_CHECK`)
   if an excused case ended in anything but `UnsupportedCheckError`, or if any
   bootstrap showed proof of work or an expiry from the provider that the excuse
   denies. When the provider only documents its expiry, the adapter also
   implements `observeDocumentedLifetime`, which records when the resource was
   created, last seen and gone. The trust gate compares all of it with the
   definition.
4. **Consumed.** `selectionEvidenceFacts(artifact, verifier)` fills
   `evidenceExpiresAtMs` and `evidenceSignatureValid`;
   `conformanceOutcomeFromArtifact(artifact)` fills a
   `ProfileImplementation.conformance`. Signature validity comes from an injected
   `EvidenceVerifier`, never from the artifact vouching for itself.
5. **Expires.** Evidence stops counting `freshnessWindowMs` after the run — 30
   days by default, 90 at most. Nobody has to remember to retract it: past that
   instant `selectCapabilityImplementation` rejects the candidate with
   `EVIDENCE_STALE`, and a `fail` or `unknown` conformance verdict rejects it with
   `CONFORMANCE_FAILED`. Both directions fail closed, which is asserted in
   `test/anonymous-evidence-freshness.test.ts`.

## Verification

```bash
pnpm --filter @hobo/testing-conformance typecheck
pnpm --filter @hobo/testing-conformance run build
pnpm --filter @hobo/testing-conformance run test
pnpm exec turbo run test --filter ./packages/internal/testing/conformance
```

The mandatory lanes are offline and deterministic. The live lane is opt-in and
never runs as part of them. Suite, report, and SDK-parity artifacts carry the
exported versioned schema identifiers so consumers can reject unknown versions.

## The workspace boundary gate

`pnpm run lint:boundaries` (`scripts/checks/package-boundaries.mts`) reads every
workspace package's manifest and source imports and judges each edge with
`validateBoundaryImports` and `detectWorkspaceCycles` from `src/boundaries.ts`.
It prints one line per refusal on stderr, exits non-zero if there is one, and
prints a `WorkspaceSkeletonValidatedEvent` on stdout whose `violations` holds
one record per refusal: `{ rule, from_path, to_path, effect: "deny" }`.

A refusal is raised together with its rule, so a line on stderr cannot exist
without its record. `rule` is closed — `BOUNDARY_RULES` in `src/boundaries.ts`,
`#BoundaryRule` in `data-models/conformance.cue`:

| `rule` | Refuses |
|---|---|
| `core-imports-hobo` | `@hobo/core` importing a HoBo package |
| `adapter-imports-adapter` | one adapter importing another |
| `adapter-imports-non-core` | an adapter importing anything but core ports and contract vocabulary |
| `outward-dependency` | an import from a lower layer to a higher one, including a portable package reaching a provider SDK |
| `workspace-cycle` | a dependency cycle; the record is the edge that closes it |
| `unknown-package` | an edge from or to a workspace path nobody classified |
| `orchestrator-imports-engine` | an orchestrator importing a data engine at runtime |
| `orchestrator-imports-engine-storage` | an orchestrator importing a database driver or engine-specific storage at runtime |
| `engine-imports-engine` | one data engine importing another at runtime |

### Provider SDK boundary

Keep Alchemy, Pulumi, AWS, Azure, Google Cloud, Cloudflare, Vercel and Kubernetes SDK imports in provider integrations. The package scanner checks the names and scopes in `providerSdkOf` against dependencies, peer and optional dependencies, and literal imports under `src/`, including subpaths. A development dependency stays exempt only until source imports it. Packages under `packages/internal/providers/` and `packages/providers/` implement the integration. Apps and tools can compose it directly.

### Engine neutrality

The last three rules keep migration orchestration engine-neutral (ADR-0177):

- **Orchestrators import no data engine at runtime.** An orchestrator
  (`packages/internal/core/trails`) reaches storage through the `@hobo/data-core` ports. A
  data engine is any `packages/data-<engine>` package, or one of that name
  directly under an adapter tier; `data-core` and its companions are not
  engines.
- **Orchestrators import no database driver and no engine-specific storage at
  runtime.** A driver is named by the specifier a source file writes
  (`node:sqlite`, `pg`, `mongodb`, …, and their subpaths), so a builtin is
  caught although it is never a workspace edge. `@hobo/data-eventstore-sqlite` is one
  engine's storage and is refused the same way.
- **Engines do not import each other at runtime.** They meet only through
  `@hobo/data-core`. Every engine sits on the same layer, so no layering rule
  stands between two of them.
- **Test-only edges are allowed.** A test may import a real engine or driver
  to exercise a live lane. An edge is test-only when the dependency is declared
  under `devDependencies` *and* no file under `src/` imports it: one sighting
  under `src/` makes it a runtime edge, whatever the manifest says. A type-only
  import in `src/` is still a runtime edge.
- **Provider adapters may reach the test harnesses from tests.** An adapter
  may declare `@hobo/testing-contract-harness` or `@hobo/testing-core` (whose
  `pactBackedTransport` and `chaosTransport` replay a pact) as a test-only edge.
  A runtime edge to either is still refused.

## Boundaries

The package is generic over WIT ports and adapters. It does not import runtime,
provider, IaC, build, registry, signing, or `hobo verify` implementations — it
consumes `@hobo/manifest-trust` for the evidence shape and digest, `@hobo/manifest-bindings` for
secret-reference parsing and binding round-trips, `@hobo/claims` for the
bootstrap-class and claim vocabulary, and `@hobo/manifest-profiles` for the
selection types, and implements no cryptography of its own. It ships
package-local Protobuf, CUE, and Pact evidence for the report envelope and for
the anonymous dimension (`data-models/anonymous_conformance.proto` +
`.cue`, `contracts/pacts/anonymous-conformance-adapter.pact.json`, replayed by
`contracts/consumer/anonymous-adapter-boundary.test.ts`), and records unrun
`camp` tiers honestly for later production verification.

Two more contracts sit in `contracts/pacts/`:

- `conformance-component-host.pact.json` records how a host pin is planned or
  refused; `test/component-host.pact.test.ts` replays it through
  `planComponentHost`.
- `conformance-runtime-port-backend.pact.json` records what the runtime-port
  checks ask of a backend. `test/runtime-port-backend.pact.test.ts` answers the
  checks from it and compares every call they send. `@hobo/runtime-local` runs
  the same checks against its real backend.

HoBo.CI sibling SDKs (`ci`, `ci-gh-actions`, `ci-dagger`, `ci-cf`) are registered
as application-layer packages in the boundary classifier. They compose the existing
Dispatcher without provider-layer exceptions.

`@hobo/ci-ado` and the existing `@hobo/relay` transport are registered alongside
the other CI application SDKs at layer 3;
its dependency on the portable CI runtime is covered by the workspace boundary
registry and the complete-package classification test.

The bounded audit-retention scenario also supports providers with fewer topic
slots than retained audit events by publishing and compacting on one topic.


The conformance suite registry uses the shared extension registry with
duplicate suite IDs rejected. It continues to validate descriptors on
registration and returns suites in suite-ID order.

`describeResourceOwnership` runs every resolver in a provider's registry against a
fake account the provider supplies. For each product it proves that a customer's
resource of the same name and another deployment's resource are refused with
`RESOLVER_OWNERSHIP_UNPROVEN` and left unchanged, that HoBo's own resource
converges and can be deleted, and that a create whose response was lost at any
mutation either converges on retry or, where only a recorded id can prove
ownership, is refused without a change. The fake account decides what "exists";
the check does not show that the live API accepts the mark. A product declared
`never-mutates` is checked only for leaving the customer's resource unchanged.
A product declared `content` is addressed by its bytes: `reconcile` may confirm
identical content it did not create, but `delete` still needs proof.

`heldToPact` wraps such a fake account and compares each successful answer with
the hand-authored pacts in the provider's `contracts/` folder. The call must be
recorded, with the same status, the same kind of body and every recorded
top-level field with its recorded type. A segment of the path may differ from
the recorded one only if no pact uses it in that position. Refusals are not
compared, and neither are nested fields, request bodies or the provider's live
API.

Provider packages run `test/resolver-conformance.ts` and `test/yard-event-fold.ts` with their own fixtures. Recorded resolver outcomes, native signal names and stable identifiers come from each test suite.

The calculator and network routing packages share layer 1 with backend
routing. Providers can express tariffs and network paths against these
contracts. The calculator has no workspace dependencies. The network
planner consumes calculator quotes and returns decisions. Provider I/O,
health collection, and lease enforcement belong outside these libraries.
The outward dependency check also applies to both libraries.

`checksFromReports` and `aggregateChecks` build their check records from entries, so a check named `__proto__` or `constructor` is kept as data.

The late-factory test waits until the runner has called the factory and then advances a fake clock past the case deadline.
