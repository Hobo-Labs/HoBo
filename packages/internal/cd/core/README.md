# @hobo/cd-core

HoBo.CD: the delivery sibling of `@hobo/ci-core`. It discovers or accepts immutable
**Builds** from any registry, Git host or CI, moves it through a pipeline graph
of Camps under policy, makes each Camp converge by **pull** through fenced
reconcilers on every platform, exposes it progressively, verifies it
deterministically (failing closed), and rolls it back as a Delta. Fleets are
targeted by deterministic Placement, fanned out under a failure budget, and
failed over only as a governed saga. Rails are delivered like software (INFORM,
then ENFORCE) and observed continuously as posture.

- Runbooks: [`docs/runbooks/cd/`](../../../../docs/runbooks/cd/index.md)
- Operator surface (`hobo cd`, `hobo serve cd`, `hobo incident`): `apps/cli/CD.md`

## Verify staging canary trials

Run `pnpm run typecheck` in this package to check the source and the rollout
and service tests for staging canary trials. The tests use Node's
`Promise.withResolvers` and `Array.fromAsync`. Their TypeScript project checks
those APIs without emitting files or changing the build target.

## OCI discovery

For version selection, discovery checks each selected tag with HEAD. Tags
that point to the same digest share verified manifest metadata within that
discovery. If HEAD omits the digest, discovery reads the tag and computes
the digest from its manifest. The next discovery checks the tags again.
Newest-build selection reads each candidate's creation annotation before
ranking it.

After publisher and platform verification, image pulls resolve up to four
distinct layers together, with at most 16 MiB of declared content per
parallel group. Larger layers run alone. Each layer retains its own
authorization, range recovery and digest checks. A failed group stops
the pull before the next group or a receipt. Verified layers can be reused
on a retry. The receipt follows manifest order.

## Organization catalogs

Pass `catalogs` from `openCatalogAuthority({ store })` in `CdHostInputs.planning`, with the store that holds the organizations. The Bindle name of the build is the project ID. A promotion that needs a provider the organization does not allow ends with `planning-plan-rejected` and the owner's reason. A rollback that would add a resource to such a provider, or move one there, is refused with `planning-provider-refused`. A resource that stays where it is does not block a rollback.

## Verify a completed application archive

Pass the published ZIP, tar or gzip-compressed tar bytes to `readArchive`
from `@hobo/cd-core/artifacts`. Supply that reader to
`normalizeApplicationRelease` from `@hobo/cd-core/ingest` together with
the declared release member and the tenant artifact store. Keep the original
archive digest and the normalized file index digest for later verification.
The reader never invokes a package manager or a build command.

A content member may pin its own `version` when several services ship on
different schedules. If omitted, the member inherits the release version.
The member version is part of the release identity and retained application
index. The published bytes and their digest stay unchanged.

The default limits are 512 MiB downloaded, 1 GiB expanded, 64 MiB per file,
10,000 members, 240 bytes per path and a 100-fold expansion ratio. If the
reader rejects a path, a link or a limit violation, correct the distribution
upstream and publish a new immutable artifact.

A tar is also refused when a PAX record is malformed or when a member named as
a directory (`assets/`) carries a body, because tar programs disagree on how to
read what follows.

## Layout

Each subpath export is one module with its own `README.md` (architecture,
typed failures and a **Runbook** section; `konsistent` enforces the README).

| Subpath | Module | Owns |
|---|---|---|
| `@hobo/cd-core/builds` | `src/builds/` | Build ledger, aliases, qualification, approval, retention (D2, D18) |
| `@hobo/cd-core/ingest` | `src/ingest/` | OIDC trusted publishing and attestation ingest (D3) |
| `@hobo/cd-core/sources` | `src/sources/` | Pull discovery: OCI, Git smart-HTTP, packages, HTTP index, HoBo CI, HoBo Rail (D3, I15); also the JSON helpers `encode`, `field`, `isRecord`, `isText`, `list`, `parseJson` and `text` |
| `@hobo/cd-core/artifacts` | `src/artifacts/` | Content-addressed artifact store and blob retention (D18) |
| `@hobo/cd-core/provenance` | `src/provenance/` | in-toto/SLSA via `@hobo/registry`, Sigstore bundles (D3) |
| `@hobo/cd-core/sets` | `src/sets/` | Deployment Sets, Deltas, desired-state fold (D2, D5) |
| `@hobo/cd-core/pipelines` | `src/pipelines/` | Pipeline graph, availability, lineage (D4, I16) |
| `@hobo/cd-core/windows` | `src/windows/` | Change windows and overrides (D10, I17) |
| `@hobo/cd-core/promotion` | `src/promotion/` | Promotion saga, gate, previews, Trails sequencing, rollback (D4, D11, D12) |
| `@hobo/cd-core/reconcile` | `src/reconcile/` | Reconcilers, realizers, drift, retained fields (D5, D6, D22, I2–I5). `RESOLVER_*` and `realize-failed` observations export generic operator text only; release builds blocked verdicts add stable codes plus structured credential-scope fields authored by the release script. |
| `@hobo/cd-core/verification` | `src/verification/` | Verification engine and health sources (D9, I5) |
| `@hobo/cd-core/rollout` | `src/rollout/` | Capability lowering and the rollout orchestrator (D7, D8) |
| `@hobo/cd-core/feed` | `src/feed/` | Delivery feed for agents (D5) |
| `@hobo/cd-core/agent` | `src/agent/` | Reconciler enrollment over `@hobo/fleet-core` (a fleet DEVICE with role RECONCILER), double opt-in, agent transport (D5, D19, I24, L19) |
| `@hobo/cd-core/service` | `src/service/` | Service host, tick loop and `/v1/cd/` read API |
| `@hobo/cd-core/boundary` | `src/boundary/` | CDEvents, CloudEvents webhooks, the neutral-core scan (D17, I11) |
| `@hobo/cd-core/telemetry` | `src/telemetry/` | OTel CI/CD semantic conventions, DORA, alert rules (D17) |
| `@hobo/cd-core/authz` | `src/authz/` | `CdAction` authorization (D15, I10). Agent grants and subject members are read as own properties, so a principal or member named `constructor` or `__proto__` is data, not an inherited value. |
| `@hobo/cd-core/inventory` | `src/inventory/` | Camp status, conditions, claims, taints, Camp sets (D19). Contact metadata is built with `Object.fromEntries`. |
| `@hobo/cd-core/placement` | `src/placement/` | Deterministic Placement and score snapshots (D20, I18, I19) |
| `@hobo/cd-core/fanout` | `src/fanout/` | Fan-out controller (D21, I20) |
| `@hobo/cd-core/failover` | `src/failover/` | Failover and rebalance sagas (D23, I21) |
| `@hobo/cd-core/escalation` | `src/escalation/` | On-call paging: rotation and receiver ports, missed-deadline escalation, human answers |
| `@hobo/cd-core/posture` | `src/posture/` | Policy bindings, shadow decisions, posture service (D24, D25, I22, I23) |
| `@hobo/cd-core/compose` | `src/compose/` | Composition used by `@hobo/cli` |
| `@hobo/cd-core/testing` | `src/testing/` | Reusable in-process doubles for CD boundaries |
| `@hobo/cd-core/testing/artifacts` | `src/testing/artifacts.ts` | Artifact-store test doubles: event store, telemetry, transport, credentials |
| `@hobo/cd-core/testing/artifact-store-suite` | `src/testing/artifact-store-suite.ts` | Shared Vitest suite every `ArtifactStore` backend runs |
| `@hobo/cd-core/testing/http-pact` | `src/testing/http-pact.ts` | `HttpTransport` that answers from recorded pact interactions |
| `@hobo/cd-core/testing/sources` | `src/testing/sources/` | Builds-source doubles and recorded OCI, Git and package-registry fixtures |
| `@hobo/cd-core/testing/verification` | `src/testing/verification.ts` | Verification doubles and spec builders |

`src/adapters/` is a flat folder of single-file adapters onto other HoBo
packages, each owned with the module that uses it: `planning`, `gatekeeper`,
`approval`, `trails`, `hooks` (promotion); `orchestrator`,
`hosting-transition` (reconcile); `harness`, `traffic` (rollout). Vendor and
platform types may appear only in `adapters/` and `verification/sources/`
(I11).

Frozen contract files (changed only with an ADR-0182 amendment):
`data-models/cd.proto`, `src/events.ts` (event names, streams, refusal codes,
`CD_DEFAULTS`), `src/ports.ts` and `src/index.ts`. Generated code is in
`src/_generated/`.

### Reading the journal

An event store returns at most 1,000 events per `readAll` call. Fold the journal
with `readJournal` from `@hobo/core` (re-exported by `src/journal.ts`), which reads
every page. `CdBase.store` requires a `limit` on a direct `readAll`, so an unbounded read doesn't compile.

### Shared test journal

Feed and reconciliation suites use `test/journal.ts` for clock control, append fencing and checkpoints. Feed tests also collapse duplicates in a batch and reject late renewal. Reconciliation can interrupt an append to exercise races.
Single-stream reads snapshot the stream index. Unfiltered reads snapshot the global log. Both paths use the same journal pagination and retain global positions.

### Repository files and cue in tests

Tests reach files outside the package, such as the shared SQLite provider
setup and the control API's CD pact, through `repoPath` from
`@hobo/repo-root`. The `reconcile.cue` and `sets.cue` suites vet real event
bodies with the pinned cue from `cueBinary()` and fail, rather than skip,
when cue v0.18.0 is not available.

### Testing notification delivery

Use the recording CDEvents sink with the real notification port to exercise
CD's event construction without a webhook or external service:

```ts
import { createNotificationPort } from "@hobo/cd-core/boundary";
import { createRecordingCdEventSink } from "@hobo/cd-core/testing";

const sink = createRecordingCdEventSink();
const notifications = createNotificationPort({ channels: { ops: sink }, source: "/test" });
await notifications.notify(
  { channel: "ops", subject: "promotion", body: { state: "PROMOTED" } },
  { tenant: "example", principal: { kind: "service", id: "test" }, now: () => 0 },
);
await notifications.drain();
expect(sink.events[0]?.subject.content).toMatchObject({ channel: "ops" });
```

Each sink is isolated; `events` returns copies and `clear()` resets its history.
Pass a `delivery` result to exercise failure handling. This double does not
persist dead letters or simulate webhook transport, retries, or a notification
provider.

### Shared test helpers

Provider packages import CD test helpers by package name:

| Entry | Main symbols |
| --- | --- |
| `@hobo/cd-core/testing/artifact-store-suite` | `artifactStoreTests`, `collect`, `rejection`, `META`, type `Harness` |
| `@hobo/cd-core/testing/http-pact` | `pactTransport`, type `HttpInteraction` |
| `@hobo/cd-core/testing/sources` | `MemoryEventStore`, `FixtureTransport`, `StaticCredentials`, `FakeAuthorizer`, `FakeLedger`, `asLedger`, `FakeProvenance`, `RecordingTelemetry`, `railReader`, `clock`, `context`, `digestOf`, `json`, `TENANT`, types `Exchange`, `SourceInit`, `SubscriptionInit`; fixtures `gitFixture`, `gitExchanges`, `OCI_FIXTURES`, `DIGESTS`, `COMMIT_B`, `PACKAGE_FIXTURES` |
| `@hobo/cd-core/testing/verification` | `MemoryEventStore`, `ScriptedTransport`, `MapCredentials`, `RecordingVerifyPort`, `RecordingTelemetry`, `camp`, `fid`, `clock`, `context`, `json`, `query`, `thresholdSpec`, `comparisonSpec`, `MINUTE`, `T0`, `TENANT`, type `QueryInit` |

The package-registry discovery contract is also an export,
`@hobo/cd-core/contracts/sources.packages.pact.json`, so the registry
adapter package can exercise its driver against it. cd-core tests use the
stub in `test/sources/fake-registry.ts` and never import that package.

`camp` and `fid` refuse an empty id. The artifact-store suite compares
errors with the `ArtifactStoreError` of the build it is loaded from, so a
backend that throws the published class imports the suite by package name.

The Git fixture `src/testing/sources/git.json` is recorded by
`test/sources/fixtures/generate-git.ts`. The files that held these helpers
under `test/sources/`, `test/verification/fakes.ts` and
`test/artifacts/{http-pact,backend-suite}.ts` now re-export the new modules
for importers that still use those paths.

Event corpus bodies built from entries keep keys such as `__proto__` as data.

## Boundaries

`@hobo/cd-core` is a layer-3 package. It composes `@hobo/control-plane`, `@hobo/contracts`,
`@hobo/identity-core`, `@hobo/registry`, `@hobo/stations`, `@hobo/policy`,
`@hobo/economics-dispatcher`, `@hobo/data-events`, `@hobo/fleet-core`, `@hobo/manifest-trust` and `@hobo/core`, and imports
no `provider-*`, `iac-*`, `runtime-*`, `ci*`, `broker`, `cli`, `hobo` or
`resolver-components` package (I11). Adapter packages around it:
`@hobo/cd-gitops` (publisher), `@hobo/cd-kube-fleet` (Kubernetes fleet
transport and inventory), `@hobo/cd-resolver-components` (WASM resolver host) and
`@hobo/data-eventstore-postgres` (multi-node journal).

## Fan-out status in halt and resume events

A `status` in a `fanout.Halted` or `fanout.Resumed` body must state its
`state`. CUE refuses a record that leaves it out instead of filling it in.

## Cross-Yard policy attestation

`createDeployGate` takes an optional `yardAttestation` policy. With it, a Camp
is eligible for a deployment only when its Yard presents a current signed
statement that it runs the required policy-engine build. The statement is
`YardAttestation` in `data-models/yard_attestation.{proto,cue}`, and its token
binds the SHA-256 of the statement bytes the way a HoBo-signed build
attestation does. `maxAgeMs` limits the age of the signed `attestedAtMs`.
`signers` is the trust root: it names the one identity
enrolled for each Yard.

| Refusal | Cause |
| --- | --- |
| `yard-attestation-missing` | The Yard presented nothing. |
| `yard-attestation-untrusted` | The token is expired or invalid, covers other bytes, or is signed by an identity not enrolled for this Yard; or the statement is malformed, `maxAgeMs` old or dated ahead of the clock. |
| `yard-attestation-mismatch` | The statement names another Yard or another engine build. |

A `read` that fails throws out of the gate like its other reads, so the Delta
is not rejected and the promotion can be retried. `read` sets its own deadline.

Each refusal denies the Delta whatever the Rail decides. `down` and `depart`
skip the check, so workloads can leave a Yard that lost its attestation. A
`rollback` does not skip it. Without a
`yardAttestation` policy the gate makes no attestation check. `@hobo/cli` does
not configure one yet, because no Yard publishes these statements.

## Evidence freshness

Every check of an externally supplied stamp (route and health observations,
telemetry samples, trace and log events, recovery facts, installation windows,
verification results, release-proposal observations and webhook timestamps)
goes through `isFresh(stamp, now, ttl, skew)` from `@hobo/core/freshness`.
A stamp is fresh only while `now - ttl < stamp <= now + skew`: a stamp exactly
`ttl` old is stale, and a stamp that is `NaN`, negative or dated further ahead
than the skew is never fresh. Skew is 0 everywhere except webhook signature
verification, whose Standard Webhooks tolerance applies in both directions.
The time-zone formatter cache behind change windows keeps at most 64 zones and
evicts the least recently used one.

## Runbook

Start with the symptom index in [`docs/runbooks/cd/`](../../../../docs/runbooks/cd/index.md).
Every refusal carries a `ReasonRecord` with `code` and `remediation`; the code
names the owning module, whose README has the detailed procedure.

Recurring change windows accept the weekday codes `MO` through `SU` in `BYDAY`;
unknown or incomplete weekday codes are refused.

- **A promotion is stuck.** `hobo cd status` shows its state. `AWAITING_WINDOW`
  means a closed Change window (override with `hobo cd window override`, a
  governed action); `lineage-unsatisfied` means upstream has not qualified or
  soaked; a pending approval needs `hobo cd approve <promotion-id>`.
- **A Camp does not converge.** `hobo cd camp show <camp>` lists conditions
  and taints. `LEASED=false` or `REACHABLE=false` means no reconciler holds the
  Camp's lease: check the agent (`hobo cd agent run` logs) or the conductor
  (`hobo serve cd` `/readyz`). The automatic taint `hobo.cd/member-inactive`
  (NO_PLACE) means the fleet member backing the Camp is suspended, revoked or
  missing: each Camp of a Yard with a fleet is backed by the member named after
  the Camp id's last segment in the fleet named after the Yard (a `DEVICE` when
  a reconciler serves it, else a `TARGET` the Station declares). Check it with
  `hobo fleet member list`; `hobo fleet member resume` lifts a suspension.
  Reachability still comes from the signal sources, except that a reconciler
  device the fleet sees as LOST makes its Camp `REACHABLE=false`
  (`fleet-member-lost`).
- **Rollback.** `hobo cd rollback --camp <camp> --reason <text>`. A refusal
  past a completed Trails `contract` names the compensating `expand`.
- **Fan-out halted.** `hobo cd fanout show <id>`, fix the cause, then
  `fanout resume` or `fanout rollback` (both governed).
- **Store.** SQLite for one node; more than one `hobo serve cd` replica needs
  `HOBO_CD_POSTGRES_URL` (PostgreSQL 16 or newer).

Fan-out catch-up still waits for all mandatory Camps before scheduling other
Camps. A mandatory failure stops new starts in both normal and catch-up modes;
already in-flight work may still finish. A slot absent from a scheduler input is
treated as pending when checking completion, as it is when selecting candidates.
The normal journal fold initializes a slot for every Camp. See the
[fan-out verification skill](../../../../.agents/skills/verify-cd-fanout/)
for the checked models, generated cases, and their limits.
The skill also executes four isolated implementation mutations, four TLA+
mutations, and three induction mutations so every stated guard must produce a
reproducible counterexample when removed.
Its maintained baseline records the exact reviewed commit used for those checks.

This projection shows the modeled scheduling decision, not an execution
trace. TLC explored 256 states and 256 steps; the chart hides 128 steps that
remain within a displayed state. Production is eligible only after the
mandatory pilot succeeds.

```mermaid
stateDiagram-v2
  [*] --> Evaluate
  Evaluate --> PilotEligible: evaluate gates and slots
  Evaluate --> ProductionEligible: evaluate gates and slots
  Evaluate --> PendingOrMissing: evaluate gates and slots
  Evaluate --> NoEligibleWork: evaluate gates and slots
```

### Continuing a reviewed operation

A host can pass `advanceReviewedRelease` to the CD service. Use
`createReleaseContinuation` with the application's durable store and existing
controller. Record pending execution or recovery before returning the command
decision. Only a committed acceptance enables subsequent observation. Each pass
revalidates the original grant, release identity, revision and budget. A changed
plan, expired grant, refusal or uncertain result stops the continuation.
Inspect the operation before requesting another execution. Never persist a bearer
token or rebuild artifacts to resume delivery.

### Recovering a hosted web deployment

For a production static publication or staged revision, review one target at
a time with `createReviewedDelivery`. Supply `hostedRestore.priorOperationId`
and `hostedRestore.currentOperationId` for the two latest accepted assignments
on that target. Set the recovery revision to the last healthy deployment.
Use the current deployment ID as both the predecessor and the state version.
The host reads the original receipts through `hostedReceipt`. The controller
checks their hashes, the retained release, target, deployment and rollout
history before review and again during dispatch.

Approve the recovery plan separately and enable the `restore` capability for
the target. An incident operator runs `recover`. A failed health check allows
recovery from the affected deployment. Only a healthy deployment can be the
destination. Keep observing the restored revision until its health gate passes.

### Ordering

Grants, plans and evidence expire by instant through `compareInstants` from
`@hobo/core/order`, and journal positions compare as sequences. SemVer
subscriptions order versions with the core `compareSemver`, so numeric
prerelease identifiers stay exact beyond 2^53. Builds timelines, failover
lists and compliance rollups order ISO-8601 timestamps by instant, not by
text, so fractional seconds and offsets sort correctly.

Its Vitest configs import the shared settings from the root `vitest.config.ts`
or `vitest.core.config.ts`, never from the repository's `scripts/` through `../`.

## Shared test fixtures

The Git fixture generator, `test/sources/fixtures/generate-git.ts`, imports
[`isolated-git-environment`](../../../../test/setup/isolated-git-environment.ts) first, so a
`GIT_DIR` inherited from a Git hook cannot send their `git init`, `git config` or
`git commit` to the checkout being committed.

Vitest reuses loaded modules within each CD core worker. Tests that modify
process state or module singletons must restore them before the next file runs.
Run `vitest run --sequence.shuffle.files --sequence.seed=6511` from this
package to check for file-order dependencies.

The rollout traffic test takes `observation` from `@hobo/stations/testing`, a declared dependency, never through a relative path into another package, so turbo and impact selection see the edge.

The drain tests advance fake timers, and the drift test passes its own `sleep` to the reconciler, so neither depends on how much real time a tick takes.
