# @hobo/core

Shared kernel for HoBo production packages: the event envelope (`EventEnvelope`, with
CloudEvents conversion via `toCloudEvent`/`fromCloudEvent`), capability grants and
enforcement (`parseCapabilityGrant`, `evaluateCapabilityGrants`, `inferCapabilityUsage`),
the capability-manifest bundle parser, a minimal port container (`createContainer`), and
the typed **port contracts** other packages implement: `EventStore`, `Queue`, `Streamer`,
`VirtualClock`, `ComponentHostPort`, `WrpcLinkPort`, `BindingResolverPort`,
`TrainingEnginePort`, and `EphemeralStatePort` (short-lived TTL/CAS state with
lock and capped-ring helpers; bindings in `@hobo/kv-redis-compatible` and
`@hobo/provider-upstash`).
`TrafficRoutingPort` adds provider-neutral, tenant-scoped multi-backend routing
intent with explicit `full | partial | none` realization and capability notes.

The `@hobo/core/notification` entrypoint exports the asynchronous notification
contract. The asynchronous `NotificationPort` accepts a bounded, well-formed message and
caller-chosen attempt ID. `accepted` means the provider accepted a submission,
not that any recipient received it. `unknown` means it may have accepted the
submission; the port does not promise deduplication or safe retry. A rejection
describes only this attempt and does not settle an earlier unknown attempt.

The asynchronous `DurableMessaging` port exposes finite limits and makes committed, rejected, unknown, and expired outcomes explicit. Implementations live outside core; the accompanying finite-state tests exercise bounded scenarios and do not prove an implementation correct.

`DurableQueue` is the provider-neutral asynchronous byte-and-attribute queue
contract. Its limits parser accepts bounded provider limits and copies them
without invoking accessors or proxy traps. Zero delay or zero attributes are
explicit supported limits; the host must enforce the selected limits and scope
on each operation. Operation identities use the same expiry-bound format as
durable messaging. Unknown or expired outcomes require reconciliation. This
port declares no provider implementation. `delivery-exhausted` explicitly
reports a retained message that can no longer be redelivered automatically.
The local JSON `Queue` API does not implement the component queue contract.
The bounded `DurableQueue` model checks one host, one operation, two possible
payloads, and two lease generations without modeling host restarts. It checks dispatch, retained capacity, conflicts,
and stale-lease settlement, and reaches committed effects after unknown and
expired outcomes. Provider commit, receipt durability, the clock and lease
fencing are modeled as atomic trusted actions; the model is not a proof of an
implementation or of eventual completion.
The separate `AtomicQueueCas` model explores two callers, one operation ID,
two payloads and two attempts, including competing writes, lost responses,
replay and expiry. It assumes linearizable atomic storage and does not model
serialization, leases, host restarts or implementation correctness.
`QueueCompaction` separately checks two callers and two operation identities
through receipt expiry, atomic compaction and stale writes. It assumes atomic
revision checks and does not model snapshot serialization or prove a compactor.

`Messaging.ack` and `Messaging.nack` are asynchronous and must be awaited. Live
adapters report a transport failure or deadline as `MESSAGING_SETTLEMENT_UNKNOWN`:
the broker may have applied the operation. The adapter refuses another
settlement for that delivery while its outcome is unknown. This protection is
local to the adapter instance; the host must reconcile uncertain operations and
enforce any cross-process lease fencing required by its provider.
`MESSAGING_SETTLEMENT_COMMITTED` means settlement succeeded but local event
observation failed; callers must not retry that settlement.
The bounded `model/MessagingSettlement.tla` checks an abstraction of local
settlement and lease replacement; it does not prove the implementation or
provider behavior.

## Honest scope

Implemented: parsers, derived record constructors, error taxonomies, the port
type contracts, the deterministic-clock/queue/streamer value helpers, and the
public-API surface guard (`assertCoreApiSnapshot` against `CORE_API_SNAPSHOT`).
Deliberately not here: no port has a production backend in this package — the
`EventStore`, `Queue`, `Streamer`, and host ports are interfaces plus parse
helpers; implementations live in runtime/provider packages. No I/O, no network,
no persistence.

`createTrustedVault` keeps its own copies in buffers, refuses reads after expiry,
and clears them when the event loop handles the expiry, on explicit removal,
or at normal process exit. It does not serialize their values.
Its string inputs and revealed values may have other copies that JavaScript
cannot reliably erase; it does not guarantee complete memory zeroization.

### HONEST SCOPE — deployment phases and schema diff

`ports/phase.ts` (ADR-0158) ships **vocabulary, parse boundaries, and the
`assertCapabilityPhase` enforcement primitive only**. There is no handler
pipeline and no `ctx.bindings` here: nothing in this package intercepts a
capability access, so enforcement happens where a host calls
`assertCapabilityPhase` — a host that never calls it is never protected.

`ports/schema-diff.ts` (ADR-0160) owns the canonical schema IR and the
forward-only expand/backfill/contract differ. What it deliberately does **not**
do: it emits **no SQL** (`CANONICAL_SCHEMA_DIFF_ENGINE` has no `emitSql`; SQL
emission belongs to toolchain adapters such as `@hobo/adapter-drizzle`, which
fail closed when the toolchain is missing); it models **postgres only** and
refuses any other `dialect` rather than pretending to model it; it models
tables, columns and indexes, so foreign keys, check constraints, enums,
sequences, partitions, views, triggers, and column ordinal position are **not**
represented and a schema that relies on them is under-described rather than
mis-described; the type-widening lattice is a small documented set
(`smallint→integer→bigint→numeric`, `real→double precision`,
`char→varchar→text`, plus parameter growth like `varchar(32)→varchar(64)`) and
every conversion outside it is classified as a **narrowing** — conservative on
purpose, because calling an unknown conversion safe is how an expand phase
loses data. Redefining an index in place (same name, different columns or
uniqueness) yields both an `expand` add and a `contract` drop of that name; the
differ does not model index renames, so distinct names are expected.

## Data-store vocabulary, catalog records and self-hosting

`ports/data-store-offerings.ts` is the portable data-store vocabulary bound to
the generic offering resolver. Provider ids come in two grains: the original
engine-agnostic family ids (`aws-rds`, `gcp-cloudsql`, `azure-sql`) keep
parsing unchanged, and product ids (`aws-rds-postgres`, `aws-aurora-postgres`,
`azure-postgres-flexible`, `neon-postgres`, …) name one PostgreSQL product
each; `DATA_STORE_PROVIDER_FAMILIES` maps a product to the family it refines.
Offering ids cover topology (`replica.multi-region`, `write.multi-writer`,
`ha.failover`), logical replication by direction
(`replicate.logical-publish`, `replicate.logical-subscribe`) and connection
facts (`pool.transaction`, `auth.password`, `auth.identity-token`,
`tls.public-ca`).

`ports/data-store-catalog.ts` adds evidence: `parseDataStoreCatalogEntry`
refuses an asserted claim that names no dated vendor source, `unknown` is the
only unsourced realization, and `dataStoreProfileOf` derives the resolver
profile from the claims. `ports/self-hosted-data-store.ts` is the pure
`assessSelfHostedDataStore`, which reads a provider's declared compute feature
tokens and Yard profiles and returns `can` / `cannot` / `undetermined` with
reasons. A provider package can add cited, per-product **host forms**
(`parseRegisteredHostForm`) about products it already declares; the assessment
then lists every form, so one provider can show a form that qualifies beside
one that does not. Core holds no vendor facts; the PostgreSQL catalog built from these
is in `@hobo/cloud-providers`. See
[`docs/design/postgres-backend-catalog.md`](https://github.com/Hobo-Labs/HoBo/blob/3e96e0a51e5f0d286cd9639898913ae0d304c8ba/docs/design/postgres-backend-catalog.md).

## Durable lifecycle gate leases

`ports/durable-lifecycle-gate.ts` (`createDurableLifecycleGate`) runs every
transition under an `AsyncActorLease` on its `hosting-lifecycle-gate:` stream.
The gate supplies that lease's fence token when it writes a checkpoint
snapshot. A store used for protected streams must enforce the live token at
commit; accepting the option alone is not evidence of enforcement.
Two lease rules keep a participant from leaking:

- **A failed release never undoes a commit.** After the locked work (for
  example the `ParticipantStarted` append in `begin()`) has committed, an error
  from `lease.release()` is swallowed: the lease expires on its own, and
  `begin()` still returns the participant handle, so `finish()` can remove it
  and `seal()` can complete. If the work itself fails, that error is the one
  thrown.
- **Finish and retire wait out contention.** Supervisor transitions
  (`initialize`, `drain`, `seal`, `resumeDrain`, `stop`, `open`) give up on a
  busy lease after about 800ms. `finish()` and `retireParticipant()` back off
  exponentially (10ms doubling to 500ms) for about 60s, which covers a `stop()`
  holding the lease through a slow `verifyDrained`. Every call still throws
  once its budget runs out, and callers retry: `finish()` on a removed
  participant is a no-op, and a retried `retireParticipant()` that throws
  should be followed by a `status()` read to see whether the participant has
  already gone.

## Commands

```bash
pnpm --filter @hobo/core run build
pnpm --filter @hobo/core run typecheck
pnpm --filter @hobo/core run lint
pnpm --filter @hobo/core run test
pnpm --filter @hobo/core run test:contract:consumer
pnpm --filter @hobo/core run test:contract:provider
```

## Parse, don't validate

Untrusted input crosses named parser boundaries and becomes frozen derived types:
`parseEventEnvelope` → `EventEnvelope`, `parseCapabilityGrant` → `CapabilityGrant`,
`parseCapabilityManifestBundle` → `CapabilityManifestBundle`, plus branded ids like
`ResourceId`, `QueueName`, `TrajectoryId`, and `WireVersion` from their `parse*`
functions. Failures throw typed errors (`EnvelopeParseError`, `CapabilityParseError`,
`QueueParseError`, …) — parse, don't validate. Wire forms live in `data-models/*.proto`
with CUE constraints alongside.

The deployment-phase and schema-diff ports follow the same boundary:
`parseDeploymentPhase` / `parsePhaseScope` / `parsePhaseScopeFromEnv` →
`DeploymentPhase` and `PhaseScope` (an unknown `HOBO_PHASE` or `HOBO_DEV` value
is refused, never defaulted), and `parseSchemaIr` → a deeply frozen,
name-sorted `SchemaIr` whose derived types `diffSchemaIr` turns into a
`MigrationPlan` — a pure, deterministic, forward-only expand/backfill/contract
plan whose `digest` covers the engine id and version, so an engine upgrade is a
visible plan change. Refusals carry `SchemaIrParseError` /
`PhaseParseError` codes; a phase-scoped capability touched outside its phase
raises `PhaseViolationError` with `code: "PHASE_VIOLATION"`.

Traffic routing follows the same boundary: `parseRoutingPlan` produces a deeply
frozen `RoutingPlan` with branded plan/backend/Station identifiers, while
`TrafficRoutingParseError` rejects malformed plans before adapters see them.
`parseTrafficRoutingPlanRecord` and `toTrafficRoutingPlanRecord` reconcile the
generated protobuf record/JSON enums with that frozen domain view; protobuf's
absent scalar/list defaults normalize optional `degraded`/`notes` to `false`/`[]`.

## Position in the event architecture

`@hobo/core` defines the vocabulary of the event architecture — envelopes, principal
refs, and the `EventStore`/`Queue`/`Streamer` port contracts — but hosts no actor,
appends nothing to any event store, and maintains no projection or read store itself.
Commands, events, actors, and materialized views are owned by the packages that
implement or consume these ports; this package only guarantees their records parse.

The bounded WHATWG HTTP adapter treats `TransportResponse.body` as UTF-8 text.
It rejects malformed or truncated UTF-8, preserves an observed leading BOM, and
cancels a failed response before releasing its reader. This prevents text
normalization from making different served bytes appear to match an approved
artifact digest. Binary protocols need an explicit bytes/base64 boundary;
replacement characters are not a valid binary transport.

## Shared budget policy verification

The shared policy evaluator checks scope, funded windows, measured constraints,
and projected integer costs for CI and hosting. Strict admission requires a
native-bound label supplied by the caller; the caller must authenticate that
evidence. Omitted constraints mean none; an explicit non-array constraints
value, including `null`, is refused. The
[verification skill](../../.agents/skills/verify-shared-budget-policy/SKILL.md)
records generated implementation tests, the bounded state model, the
unbounded arithmetic obligations, and their assumptions.

Malformed evaluation contexts and measurement collections or records return a
refusal. Measurement keys, units and optional targets must satisfy the same
shape rules as policy constraints. This validates the supplied evidence's
shape; the caller remains responsible for authenticating its source.
Scope identifiers and metric targets reject unpaired Unicode surrogates so
protobuf encoding cannot silently change them. Target length is measured in
Unicode code points, matching the authored CUE contract.

The model's user-facing projection collapses internal checks into the following
flow. It hides 128 same-label transitions from 256 explored steps.

```mermaid
stateDiagram-v2
  [*] --> CheckingPolicy
  CheckingPolicy --> RequestDenied: scope, window, budget, evidence or metric fails
  CheckingPolicy --> PolicyAllows: all applicable checks pass
  CheckingPolicy --> PlanNeedsEvidence: plan requires native evidence before admission
```

The bounded `QueueReclamation` model checks that completed-message reclamation
preserves live receipt references and never reuses a message identity. Reclamation
requires an unchanged store revision; the model abstracts payloads and storage.

The bounded `QueueRedrive` model checks one-effect replay, live-lease and
receipt fencing, and stale compare-and-swap. Mutations independently test the
lease, receipt and revision guards. It abstracts provider storage and
does not prove the queue implementation or external host authorization.

The bounded `QueueInspection` model checks disclosure against revocation and a
changed revision between reads. It assumes a truthful linearizable store and
does not prove the implementation, payload content or later authorization.

The bounded `QueueExport` model assumes a trusted host confirms a durable sink
receipt and checks that confirmation uses an unchanged queue revision. It does
not prove sink delivery, idempotency, the host or the implementation.

The bounded `QueuePagination` model checks ordered message-ID scans and requires
the caller to restart when the observed revision changes. It abstracts payloads
and does not prove the implementation or enforce caller behavior.

The bounded `QueueSnapshotTime` model checks that lease expiry during a paged
scan does not admit messages outside the original observation time. It abstracts
provider clocks and does not prove the implementation.

The bounded `model/NotificationSubmission.tla` explores authorization at dispatch
and disclosure, rejection before dispatch, and unknown outcomes before or after
provider commit. The model abstracts a single submission and a trusted transport;
it does not prove an implementation or guarantee message delivery.

The `@hobo/core/cryptography` port defines bounded asynchronous encryption and
decryption requests. Request bytes are copied before a provider can use them;
shared-memory views are rejected. A completed result carries owned result bytes,
a rejection occurred before dispatch, and an unknown result requires the caller
to account for a provider operation that may have occurred. A provider may
impose smaller input bounds and must disclose them. Signing and verification are
separate operations and are not implied by this port. An attempt ID is for
correlation; it does not deduplicate calls or guarantee that a retry is free.

## Bindles (`@hobo/core/bindles`)

Minimal v1 closure-builder surface for explicit Bindle authoring. Assembly creates
provider-agnostic manifest objects only — no runtime semantics (ADR-0072).

Manifest scope `policy` metadata survives parsing and canonical serialization. Budget
limits and contract-effect/resilience references therefore participate in the manifest
hash; removing or changing them changes the deployment input. Malformed policy objects
are rejected. Financial enforcement belongs to the hosting planner and shared authority
([budgeted hosting transitions](https://github.com/Hobo-Labs/HoBo/blob/3e96e0a51e5f0d286cd9639898913ae0d304c8ba/docs/design/hosting-budget-transitions.md)).

Use `b.project()` for an infrastructure project that owns or groups other
resources. It is a deployment dependency, not an HTTP entrypoint; use `b.web()`
or `b.api()` for the application that serves requests.

Ordinary HTTP handlers infer an HTTP capability without requiring a particular
execution host. Container and Wasm-component dependencies infer their actual
runtime requirements, including both when they occur together. An explicit
runtime declaration is retained alongside those inferred dependencies. To
require Wasm for an ordinary handler, declare `runtimes: ["wasm"]` explicitly;
older inferred Bindles labeled all HTTP handlers as requiring Wasm. A saved
definition retains that older requirement until it is regenerated and reviewed.

The canonical shared budget language is `policy.budgetPolicy` with discriminator
`hobo.budget-policy/v1`. Parsing uses `@hobo/core`'s typed policy contract and
rejects unknown controls, unsupported objectives/currencies, malformed funding
windows and per-resource placement of this shared scope policy. The complete
declaration survives serialization and participates in the manifest hash.

### Features · experiments · rollouts (Harness IfC)

```ts
import {
  features,
  declareExperiment,
  rollout,
  sessionReplay,
  APP_KIT_KINDS,
} from "@hobo/core/bindles";

// App Kits (api/web/service/ui/websocket/job/wasm-component) — not "membrane types".
// Session Replay (ADR-0137): every App Kit is annotated for local capture by default.
// Opt out: b.api(handler).with(sessionReplay({ enabled: false }))
void sessionReplay;
void APP_KIT_KINDS;

export const appFeatures = features({
  "new-checkout-flow": {
    state: "ENABLED",
    percentage: 10,
    variants: { control: false, treatment: true },
    defaultVariant: "control",
    killSwitch: false,
  },
});

export const checkoutExp = declareExperiment("checkout-exp", {
  flag: "new-checkout-flow",
  variants: ["control", "treatment"],
  metrics: ["conversion"],
});

export const canary = rollout({
  name: "checkout-canary",
  flag: "new-checkout-flow",
  stages: [{ percent: 5 }, { percent: 25 }, { percent: 100 }],
  traffic: "gateway-weighted",
  autoRollback: true,
});
```

Runtime evaluation and progressive composition live in `@hobo/identity`
(`FeatureFlagStore`, `createHarness`) — see ADR-0044
and ADR-0083.
`featureSpecsToStoreInputs` returns flag-store inputs and omits `targeting`
when a feature does not define it.

### Continuity: HA/DR, replication and migration policy

A stateful resource (`data`, `kv`, `bucket`, `queue`, `topic`, `secret`)
declares how much a failure may lose and how HoBo keeps it moving, with the
`continuity` trait:

```ts
const journal = b.data().with(continuity({ tier: "standard" }));
const cache = b.kv().with(continuity({ tier: "rebuildable" }));
```

| tier          | loses at most | fails over after | standbys | backups    |
| ------------- | ------------- | ---------------- | -------- | ---------- |
| `rebuildable` | everything    | 1 min            | 0        | none       |
| `standard`    | 5 min         | 1 min            | 1        | daily, 7   |
| `critical`    | 30 s          | 15 s             | 2        | hourly, 48 |

Any field can be overridden: `recoveryPointMs`, `failoverAfterMs`, `standbys`,
`migration` (`continuous` keeps moving the data to the cheapest configured
backend that still meets the policy; `on-failure` moves only when the writer
fails), `backupEveryMs`/`backupsKept`, and `monthlyBudgetMicros`. A policy
that cannot keep its promise is refused (`restore` with no standby and no
backup; a recovery point under a second with standbys). The trait names no
provider; `continuityFleetPlan` in `@hobo/backend-routing` turns it into the
fleet's policy, the standbys placement asks for and the copy cadence. Schema:
`data-models/bindles.{proto,cue}` `ContinuityPolicy`.

### Cadence: when a schedule runs

A schedule declares its cadence with the `cadence` trait, a five-field cron
expression; what it runs is its one dependency (a queue gets a message, a
service is invoked):

```ts
const repair = b.schedule().dependsOn(queue).with(cadence("*/15 * * * *"));
```

The planner carries it on the intent (`ResourceIntent.cadence`) to the plan
node's realization parameters (`{ cron, target }`), where the provider runs it:
a Cloudflare Cron Trigger on the Worker, or the `schedules` entry a Vercel
deployment's `vercel.json` declares for a queue. `cadenceViolations` reports a
cadence on anything but a schedule, or a schedule that does not run exactly one
resource.

### Parse, don't validate

`bindle()` returns frozen `BindleManifest` derived types. Invalid dependency handles are
unrepresentable past the builder seam.

Nameless Bindles compile as `app`. Provider pins fail with the exported stable error code and
remediation text because provider selection belongs on a Yard.

`pnpm --filter @hobo/core run test:schema` vets manifest fixtures with `HOBO_CUE_BIN`,
the root `.tools/cue/v0.14.0/` cache populated by `pnpm run test:schema`, or `cue` on `PATH`.

### Event architecture

Bindle collection is modeled as a command that emits manifest snapshot events for downstream
lowering actors. Projections materialize resource descriptors and `dependsOn` relationships;
snapshots land in the read store for SDK slices — actors emit events and never mutate read models
in place.

### HTTP entrypoint typing

Component entrypoint factories may return a framework-neutral
`(Request) => Response | Promise<Response>` handler or an object with that
`fetch` signature, alongside the existing JSON/handler-object forms. This
matches what local component hosts accept; no framework types enter Bindles.
The `hello-bindle` Hono example and `multi-cloud-shop` function-handler example
are checked with their own `typecheck` scripts as well as runtime tests.
This adjusts the TypeScript behavior surface, not the manifest Protobuf/CUE
records; the existing SDK-lowering PACT tests remain the manifest boundary.
Declared component constructors accept ordinary class instances; entrypoint result typing remains unchanged.

## Camps (`@hobo/core/camps`)

Production home of `camp()`, `providerSelection()`, resolution-precedence
descriptors (`resolutionPrecedenceFor`), and offline `resolveLocalBindings` for
local Camp development. A Camp is **provider-neutral until attached to a Yard**;
the **Yard owns provider selection**, and the Camp **infers** provider from that
Yard (or from Yard placement policy). Camps do not own Bindles and do not select
cloud providers. Camps can move between Yards via Trails.

Give a Camp a `logicalId` to identify it across independently declared Yard
placements. Its `id` identifies the current placement, and the Yard determines
its provider. Attaching an existing Camp to a new Yard retains its logical ID
and its authored configuration while deriving the new Yard's provider:

```ts
import { camp } from "@hobo/core/camps";
import { yard } from "@hobo/core/yards";

const production = camp("production", { logicalId: "checkout/production" });
const east = yard("east", { provider: "aws", camps: [production] });
const west = yard("west", { provider: "gcp", camps: [production] });
// Both placements have logicalId "checkout/production".
```

Declare only the current placement in a CD topology. A live move additionally
uses a Trail to transfer state and cut over; changing the declaration alone
does not transfer data or retire the former provider's resources.
Pre-upgrade serialized placements can be restored in their existing Yard. To
move one, reconstruct it from its original provider-neutral Camp declaration;
its serialized resolver configuration may contain source Yard overrides.

**API residual:** `defaultProvider` / `tiers` / `bindings` on `camp()` are
**rejected at parse** (`Camp must not select a cloud provider`).
`providerSelection(...)` is a descriptor helper for within-provider mapping /
tests — not a Yard substitute. Deprecated type fields document migration only
([design residual note](https://github.com/Hobo-Labs/HoBo/blob/3e96e0a51e5f0d286cd9639898913ae0d304c8ba/docs/design/devx-devenv-nix.md#design--code-residual-hobocamps)).

### Honest scope

Implemented: parsing/normalizing camp configs into frozen `Camp` and
`ProviderSelection` values, precedence tables (`ResolutionPrecedenceRecord`),
canonical manifest hashing (`canonicalManifestHash`, sorted-key sha256), and
`resolveLocalBindings`, which substitutes lazy `${resource.property}` tokens in
a `WiringManifest`'s env through a caller-supplied `BindingResolverPort` — and
refuses any camp whose **derived/inferred** provider is not `local`. Not here: no
deployment, no cloud provider calls, no binding resolver implementation of its own.

### Commands

```bash
pnpm --filter @hobo/core run build
pnpm --filter @hobo/core run typecheck
pnpm --filter @hobo/core run lint
pnpm --filter @hobo/core run test
```

### Parse, don't validate

Untrusted provider-mapping input crosses the `providerSelection(...)` and
`camp(...)` parser boundaries and becomes deep-frozen derived types
(`ProviderSelection`, `Camp`, `ResolutionPrecedenceRecord`); ids and env names
are normalized once at construction, resolution failures throw
`BindingResolutionError`, and downstream functions accept parsed `Camp` values,
never raw DTOs — parse, don't validate. Wire forms live in
`data-models/topology_camp.proto` with CUE constraints alongside.

### Position in the event architecture

This package hosts no actor and appends nothing to an event store itself — a
`Camp` is an immutable value object. In the platform model it is the snapshot
carried on the `topology.CampComposed` event: composing a camp is the command,
the composition actor and event store live upstream in the deployment stream,
a camp-registry projection folds composed camps into the read model, and
`resolveLocalBindings` is a read-side consumer of that mapping for local dev.

## Yards (`@hobo/core/yards`)

Authoring topology for **Yard** — the provider-scoped control surface that holds
Camps, policy, placement intent, and **capability binding rows** in the
Bindle ⊂ Camp ⊂ **Yard** ⊂ Junction model.

This package is **thin by design**: topology objects and shape export, not the
full hosted control plane. Runtime composition lives in `@hobo/cloud` / `@hobo/hobo`
and examples such as [`self-host-yard`](../../examples/self-host-yard/README.md).

### API

```ts
import {
	yard,
	yardToShape,
	parseYardBindings,
	seedLocalhostYard,
	TOPOLOGY_CONTRACT_VERSION,
} from "@hobo/core/yards";

const y = yard("aws-prod", {
	provider: "aws",
	bindings: [
		{ profile: "data.relational/v1", productId: "aws:rds-postgres" },
		{ profile: "web.static/v1", productId: "aws:s3-website" },
	],
});

const shape = yardToShape(y); // shape.bindings is the canonical row set
```

#### Exported surface

| Symbol | Kind | What it is |
|---|---|---|
| `TOPOLOGY_CONTRACT_VERSION` | const | Pins the authoring contract of a `Yard` record |
| `yard(name, config)` | parse | The Yard parse boundary; returns a frozen `Yard` |
| `yardToShape(yard)` | projection | Planning-shape record, including `bindings`, for consumers that must not import this package |
| `Yard` / `YardConfig` | type | Parsed Yard and its authoring input |
| `YARD_BINDING_CONTRACT` | const | `"hobo.yard-binding/v1"` |
| `YARD_BINDING_PROFILE_PATTERN` | const | Capability-profile id grammar (ADR-0151) |
| `parseYardBindings(rows, options?)` | parse | Row-set parse boundary; canonicalizes and refuses |
| `YardBindingError` / `YardBindingErrorCode` | error | Typed refusal carrying `code` and the offending `profile` |
| `YardBinding` / `YardBindingInput` | type | Parsed row and its authoring input |
| `defineYard(name, config)` | compile | Slot-keyed authoring; compiles slots to rows and returns a `Yard` via `yard()` |
| `slotOf(yard, profile)` | pure fn | Which capability slot a row's profile belongs to, for diagnostics |
| `YardSlots` / `DefineYardConfig` | type | Slot map and the slot-keyed authoring input |
| `YardDefineError` / `YardDefineErrorCode` | error | `SLOT_PROFILE_MISMATCH`, `SLOT_KEY_MISMATCH`, `YARD_REGION_CONFLICT` |
| `defineStation(name, config)` | compile | Station **registration** manifest (never containment — ADR-0131) |
| `STATION_MANIFEST_CONTRACT` | const | `"hobo.station-manifest/v1"` |
| `DefineStationConfig` / `StationManifest` | type | Station registration input and manifest |
| `StationDefineError` / `StationDefineErrorCode` | error | `STATION_NO_YARDS`, `STATION_DUPLICATE_YARD` |
| `LOCALHOST_YARD_NAME` / `LOCALHOST_PROVIDER_ID` | const | `"yard:local"` / `"local"` |
| `seedLocalhostYard(observations)` | pure fn | Builds the localhost Yard seed from host capability observations |
| `LocalhostCapabilityObservation` / `LocalhostYardSeed` | type | Seed input and output |
| `SeedProvenance` / `SeedFidelity` | type | How a seed row arose, and how faithful it is |
| `HOBO_YARDS_PACKAGE` | const | Package id string |

### Yard binding rows (ADR-0157)

A Bindle names a capability profile and says nothing about how it is satisfied.
The **Yard** is the binding authority: its rows say which of the provider's
offerings are admissible for a profile here.

Two properties are load-bearing:

- **Rows are a set, not an ordered list.** `parseYardBindings` sorts on
  `(profile, productId ?? "", connectivityId ?? "")` and refuses duplicate
  triples. Authoring order must never reach selection, because ADR-0151 fixes
  selection as hard gates followed by lexicographic ordering — never a weighted
  score. **Rows filter candidates; they never rank them.**
- **Parse checks grammar and shape only.** It does not infer a product's
  provider from its id prefix — that would make a naming convention
  load-bearing, which ADR-0144 forbids. Whether a named product actually belongs
  to this Yard's provider is a resolution-time gate run where the product
  catalog exists (`@hobo/cloud`), not here.

Refusal codes: `YARD_BINDING_PROFILE_INVALID`, `YARD_BINDING_EMPTY_CONSTRAINT`,
`YARD_BINDING_DUPLICATE`, `YARD_BINDING_CREDENTIAL_PROPERTY`,
`YARD_BINDING_PIN_CONFLICT`. A row is never silently dropped: a dropped row is a
portability lie.

### Slot authoring — `defineYard` (rows are a compile target)

Binding rows are the planner's IR. They are the right thing to *store* and the
wrong thing to *type*: authoring one by hand means typing a capability-profile
string, a product id, and an untyped property bag — no autocomplete, no slot
vocabulary, nothing that notices when a row lands under the wrong capability.

**Before** — raw rows, all strings:

```ts
const y = yard("aws-prod", {
	provider: "aws",
	regions: ["us-east-1"],
	bindings: [
		{
			profile: "data.postgres/v1",
			productId: "aws.rds-postgres/v1",
			properties: { "aws.engineVersion": "16" },
		},
		{ profile: "bucket.s3-compatible/v1", productId: "aws.s3/v1" },
	],
});
```

**After** — slots, typed end to end. The provider package emits the
`SlotBinding` records (`@hobo/core`'s `slotBinding()` parse boundary), so the
profile string is never typed by an operator:

```ts
import { defineYard, slotOf } from "@hobo/core/yards";
import { postgres, s3 } from "@hobo/provider-aws";

const y = defineYard("aws-prod", {
	provider: "aws",
	region: "us-east-1", // sugar for regions: ["us-east-1"]
	data: postgres({ engineVersion: "16" }),
	bucket: s3(),
});

slotOf(y, "data.postgres/v1"); // "data"
```

Both produce the **same** `Yard`: `defineYard` compiles slots to
`YardBindingInput` rows and hands them to the existing `yard()`, so
canonicalization, credential screening, duplicate and pin-conflict refusal, and
deep freezing all still happen in one place. It adds exactly three refusals of
its own:

| Code | When |
|---|---|
| `SLOT_PROFILE_MISMATCH` | The profile's family disagrees with its slot (`bucket: data.postgres/v1`), or the family is outside the slot vocabulary. The family is the profile's first dot-segment, with the ADR-0151 aliases `secret-ref`→`secretRef` and `realtime`→`webhook`. |
| `SLOT_KEY_MISMATCH` | A binding is filed under a slot key other than the one it declares. |
| `YARD_REGION_CONFLICT` | `region` and `regions` are both authored and disagree. |

One slot may carry several bindings (`bucket: [s3(), glacier()]`); the existing
`YARD_BINDING_DUPLICATE` still catches two that collapse to the same row.
Slots are compiled in the fixed `CAPABILITY_SLOTS` order, never in object-key
order, so **authoring order cannot change the resulting Yard**.

#### `defineStation` — registration, not containment

A Station is control-plane **occupancy** and is never a parent of a Yard
(ADR-0131 fixes `Bindle ⊂ Camp ⊂ Yard ⊂ Junction` as the containment axis;
Station is not on it). `defineStation(name, { yards })` therefore emits a
`StationManifest` describing what a Station's conductor **brokers** — sorted
`yardRefs` plus the Yards themselves — with `station()`'s isolation defaults
(`tenant = name`, `residency = "local"`, `airgap = false`,
`trustDomain = "<name>.hobo.local"`). The composition root hands the manifest to
`station()`; this package does not import `@hobo/stations`, so Stations stay
free of Yard coupling. An empty `yards` array (`STATION_NO_YARDS`) and a
duplicate Yard name (`STATION_DUPLICATE_YARD`) are refused — a Station brokering
nothing is an authoring mistake, not an empty default.

### The localhost seed

`seedLocalhostYard(observations)` maps the Bindle catalog primitives
(`web, api, service, data, kv, bucket, queue, topic, secretRef, webhook, schedule`) onto
the local implementations that stand in for them, and returns a **real** `Yard`
— built by the same `yard()` every authored Yard goes through.

It is pure: no filesystem, no clock, no randomness. The same observations always
produce a deep-equal seed, ordering included, and presence is a union over the
observations rather than last-write-wins so input order cannot change the
answer. A primitive whose enabling capability was not observed, or which has no
local implementation at all, lands in `unavailable` with a reason naming what to
change — never silently omitted.

### Parse, don't validate

Every authored input crosses a parse boundary here and comes back as a frozen,
canonical **derived type**; there is no "validate then use the raw input" path
and no partially-valid record.

| Boundary | Input | Derived type |
|---|---|---|
| `yard(name, config)` | `YardConfig` | `Yard` (deep-frozen; string lists deduped+sorted; credential-shaped property keys refused) |
| `parseYardBindings(rows, options?)` | `readonly YardBindingInput[] \| undefined` | `readonly YardBinding[]` (canonical set; typed `YardBindingError` with a `code` on refusal) |
| `seedLocalhostYard(observations)` | `readonly LocalhostCapabilityObservation[]` | `LocalhostYardSeed` (frozen; malformed `capability:<kind>:<slug>` ids are refused) |
| `defineYard(name, config)` | `DefineYardConfig` | `Yard` — a **compile** step, not a second parse: it checks slot/profile agreement and region coherence, then delegates every other rule to `yard()` |
| `defineStation(name, config)` | `DefineStationConfig` | `StationManifest` (frozen; sorted refs; empty or duplicate registrations refused with a `code`) |

Failures throw rather than returning a degraded value, and the negative tests
assert the error **`code`**, not the message.

### Event architecture

This package is **pure and owns no aggregate**: it holds no state, appends
nothing, and starts no process. It sits upstream of the event flow.

A `yard(...)` call is the value an authoring **command** carries. The Yard actor
in the control plane is what turns that command into the `yard.Registered`
**event**, and binding-row state rides that event — there is deliberately no
`binding.Declared` fact, because a row has no independent lifecycle. That
**actor** appends into the durable **event store**, where **projections**
(materialized views) build the topology view the **read store** serves to the
planner and the dashboard, with **snapshots** backing current Yard status.
Downstream, `@hobo/bindings` emits the `binding.Resolved` / `binding.Projected`
/ `binding.Unavailable` family when these rows are actually applied at
resolution time.

### HONEST SCOPE

- **Rows are parsed, not resolved.** `parseYardBindings` proves grammar, shape,
  credential-freedom, and pin non-conflict. It cannot tell you whether
  `aws:rds-postgres` exists, whether it belongs to your provider, or whether any
  candidate survives the row — those are resolution-time gates
  (`YARD_BINDING_PRODUCT_UNKNOWN`, `YARD_BINDING_PROVIDER_MISMATCH`,
  `YARD_BINDING_EXCLUDED_ALL`) owned by the selection path in `@hobo/cloud`.
- **The localhost seed's fidelity labels are declared, not measured.** The seed
  performs no probing: it reports the fidelity the seed table asserts for each
  local stand-in (`local:in-memory-queue` is `simulated`, a local HTTP server is
  `real`). A `real` label describes the local implementation's semantics — it is
  not a claim that any runtime executed real `.wasm` bytes.
- **The seed does not discover anything.** Capability observations are an input.
  Producing them (Station discovery) belongs to `@hobo/stations`; this package
  only decides what a given set of observations entitles `yard:local` to claim,
  and fails closed when an observation is missing.
- **`SeedProvenance` includes `"declared"`, which this seed never emits.** The
  built-in table yields `"default"` (needs nothing from the host) or
  `"discovered"` (justified by an observation); `"declared"` exists for
  operator-declared rows a future authoring path will supply.
- **`defineYard` proves slot hygiene, not deployability.** Slot/profile
  agreement says the row is filed under the capability it claims; it says
  nothing about whether the product exists, belongs to this provider, or
  survives selection — same resolution-time gates as any hand-written row.
- **`defineStation` emits a manifest, it does not run a Station.** Nothing here
  registers, brokers, or reaches `@hobo/stations`; the composition root hands
  the manifest to `station()`. `yardRefs` is registration (ADR-0131), never a
  containment claim.
- **No YardRuntime, planner, or live cloud here.** Topology authoring only — do
  not equate "`@hobo/core/yards` exists" with "hosted Yard product".

| Concern | Status |
|---|---|
| Topology authoring (`yard()`) | Implemented |
| Binding row parse + canonicalization | Implemented |
| Slot authoring (`defineYard`, `slotOf`) | Implemented (compiles to rows; no new parse rules) |
| Station registration manifest (`defineStation`) | Implemented (manifest only; no Station runtime) |
| Binding resolution / provider coherence | **Not** this package — `@hobo/cloud`, `@hobo/bindings` |
| Localhost seed | Implemented (pure; fidelity declared, not probed) |
| Full YardRuntime / planner / live cloud | **Not** this package — see `@hobo/cloud`, `@hobo/hobo` compose |
| Package maturity | Thin topology |

### Scripts

```sh
pnpm --filter @hobo/core test
pnpm --filter @hobo/core build
```

### Related

- `@hobo/core/camps` — Camp topology objects
- `@hobo/bindings` — capability bindings, connectivity, and the resolution event family
- `@hobo/capability-profiles` — the profile ids binding rows name
- `@hobo/junctions` — cross-Yard federation topology (thin)
- `@hobo/cloud` — control-plane runtime (private)
- `examples/self-host-yard` — disk-backed Yard composition example

### Builder authoring (`buildStation` / `buildYard` / `buildCamp`)

`builder.ts` adds a callback-and-chaining front end over `defineStation`,
`defineYard` and `camp()`, giving Station, Yard and Camp the shape `bindle()`
already has. It is **additive**: `yard()`, `camp()`, `defineYard` and
`defineStation` keep working exactly as they do now.

The three entry points are named `buildStation` / `buildYard` / `buildCamp`
here because `yard` and `camp` in this workspace already name the parse
boundaries the builders compile into. `@hobo/cloud-providers` re-exports them as
`station` / `yard` / `camp`, which is the intended authoring import — see that
package's README for the full surface and its worked example.

The load-bearing property is that this is a front end, not a second parser:
every builder terminates in the existing functions, so `SLOT_KEY_MISMATCH`,
`SLOT_PROFILE_MISMATCH`, `SLOT_BINDING_CREDENTIAL_PROPERTY`,
`YARD_BINDING_DUPLICATE`, `YARD_BINDING_EMPTY_CONSTRAINT`, `STATION_NO_YARDS`,
`STATION_DUPLICATE_YARD`, `camp-provider-selection-forbidden` and
`camp-bindle-ownership-forbidden` still fire unchanged.
`test/builder.test.ts` drives each of them through the builder and pins builder
output to the `defineYard` / `defineStation` authoring of the same topology.

Determinism is preserved the same way `defineYard` preserves it: slots compile
in `CAPABILITY_SLOTS` order (the ten slot methods are installed from that
constant, so the surface cannot drift from the vocabulary), nested Camps sort by
id before reaching `yard()`, and `defineStation` already sorts its Yards.

## Claims (`@hobo/core/claims`)

The durable lifecycle for work that exists before anyone owns it.

An anonymous deployment is not a permanent resource plus a claim URL. It is a
**guest lease** with an expiry the provider decides, and a **claim bundle** that
may span several providers with independent deadlines. This package owns that
lifecycle. Provider packages implement strategy operations; they never carry
their own reducer.

### What is in here

- `types.ts` — `GuestLease`, `ClaimBundle`, `ClaimItem`, continuity grades, and
  the stable `ClaimError` codes.
- `events.ts` — the command and event families, plus `assertNoSecrets`, the
  guard that refuses to append an event carrying a claim URL, token, connection
  string, or key.
- `reducer.ts` — the pure reduction from state plus command to state plus
  events.
- `one-time-action.ts` — encrypted, session-bound, single-use storage for
  sensitive human actions such as a claim URL.

### Three independent state machines

A transition in one proves nothing about the others, and the reducer enforces
that separation:

```
Human HoBo session:  anonymous guest -> authenticated owner
Agent principal:     unregistered -> pre-claim -> human-bound | revoked
Infrastructure:      temporary/sponsored resource -> owner-controlled | expired
```

A human can own the infrastructure while the pre-claim agent is revoked. An
`auth.md` agent claim never completes an infrastructure claim.

### Invariants the reducer holds

- A provider redirect or a `success: true` response is not ownership. An item
  completes only after provider observation **and** independent verification.
- A bundle completes only when every required item completes and every mandatory
  rotation and bootstrap revocation has finished.
- The earliest deadline is derived from item deadlines, recomputed
  deterministically, never stored as an independent fact.
- Partial claims are explicit and repairable; they are never flattened into
  success or failure.
- A stale fence cannot complete a claim or migration after the lease moved.
- Migration cutover happens only after destination verification; source cleanup
  only after cutover and the configured rollback window.

### Parse, don't validate

Commands cross one parse boundary and become derived domain types before the
reducer sees them: instants, fencing tokens, subject refs, and one-time action
references are parsed values, not raw strings, so an unbounded or unscoped input
is unrepresentable inside the state machine. The protobuf records in
`data-models/` are the wire form of the durable aggregate.

### Event architecture

`reduce` is the pure core of the claim coordinator **actor**. It accepts
**commands** (`BeginClaimItem`, `VerifyOwnership`, `RotateCapabilityBinding`,
`ExpireGuestLease`, …) and returns **events** (`ClaimItemStarted`,
`OwnershipVerified`, `CapabilityBindingRotated`, `GuestLeaseExpired`, …) that the
host appends to the durable **event store**. **Projections** fold that stream
into the **materialized views** the CLI and site read; periodic **snapshots**
back the **read store** that answers current status. Provider effects happen
outside the event-store transaction, keyed by idempotency and adopted on an
ambiguous timeout, so a retry never creates a second provider resource.

### Admission controls

`admitAnonymousDeployment` is the pure gate in front of everything above.
Anonymous provisioning spends an operator's money and free tier, so a request is
checked against per-session and per-risk-bucket quotas, concurrency ceilings,
sponsor resource counts and budget, TTL and rollback-window bounds, payload and
file-count limits, and a poll interval before an offer is ever compiled. Every
violated ceiling is reported, not just the first. Provider and recipe kill
switches are policy data rather than code, so stopping a misbehaving provider
does not require a deploy.

### One-time actions

A claim URL is bearer authority. `createOneTimeActionStore` encrypts it at rest,
binds it to tenant, project, session, and audience, redeems it once, and expires
or revokes it independently. The value never enters an event payload, a log, a
trace, or a public read model; only the reference does.

### Contracts

- `data-models/claims.proto` / `.cue` — records plus the invariants that keep a
  claim honest (a multi-provider bundle cannot call itself atomic; a completed
  item must carry evidence).
- `contracts/pacts/claim-coordinator-strategy.pact.json` — the coordinator to
  provider-strategy boundary, including observation that deliberately does not
  complete an item.

Run `pnpm --filter @hobo/core test` for reducer, admission, one-time action,
and provider-strategy contract coverage.

The foundation layer also refreshes the root lockfile; `pnpm run install:check`
verifies that current trunk plus these workspaces installs frozen.

## Contracts (`@hobo/core/contracts`)

The Contract IR + `can-deploy` compatibility engine + the composed **Gatekeeper**
for HoBo's contract and policy planes (S2-07).

The Gatekeeper sits in front of every deploy and composes four gates into one
explainable, machine-readable decision — the can-deploy contract check, the
`@hobo/core/policy` policy decision (imported and **run**, never reinvented), an
obligation check, and a cost/quota check. Every evaluation records a
`policy.Decided` fact even when it allows.

**Effects + resiliency (ADR-0136):** optional `effects: EffectSpec` (Verse-inspired
purity lattice + domain I/O) and `resilience: ResilienceProfile` (secondary
visibility layer; deterministic retry; never retries `policy.Decided` / terminal).
Export via `toEffectManifest` / `formatContractDescribe`; harness integration in
`@hobo/contract-harness`.

```ts
import {
  createBoundaryContract,
  checkCompatibility,
  evaluateGatekeeper,
  pureEffects,
  createResilienceProfile,
  formatContractDescribe,
  toEffectManifest,
} from "@hobo/core/contracts";

// Contract IR: is api@v3 compatible with what worker@v2 expects?
const prev = createBoundaryContract({ version: "1.2.0" });
const next = createBoundaryContract({
  version: "3.0.0",
  requiredShape: { format: "json-schema", requiredFields: ["id"], providedFields: ["id"] },
});
checkCompatibility(prev, next); // -> { kind: "breaking", reasons: [...] }

// Gatekeeper: contract + policy + obligations + cost/quota -> one decision.
const decision = evaluateGatekeeper({
  request: {
    subject: { kind: "agent", id: "agent:deployer" },
    action: "hobo:delta:promote",
    resource: { kind: "deployment", id: "deployment:checkout-prod" },
    phase: "apply",
    context: { target: "prod" },
  },
  deployedState: { contracts: [prev] },
  candidate: { plan: { objective: "cost", resources: [] }, contracts: [next] },
  costQuota: { quota: "deployments/day", used: 7, limit: 20 },
});
// decision.decision === "deny", decision.reasons[0].code === "required-field-removed"
// decision.policyDecided.type === "policy.Decided"  (recorded even on allow)
```

Composes [`@hobo/core/policy`](policy) and reuses the port vocabulary from
[`@hobo/core`](kernel); the `DeploymentPlan` a deploy gates over is mirrored
structurally so this package stays inward of `@hobo/cloud`.

## Policy (`@hobo/core/policy`)

Production policy decision model and built-in TypeScript engine. S3-07 (HOBO-633)
promotes agent guardrails (FR-022, BR-011): per-action-class approval gates,
`spendCapUsd` enforcement, and destroy protection with event-sourced
`policy.Decided` facts.

### Exports

- `@hobo/core/policy` — policy IR parsers plus agent guardrail evaluation.
- `@hobo/core/policy/guardrails` — agent guardrail surface only.

### Verification

```sh
pnpm --filter @hobo/core test
pnpm --filter @hobo/core test:contract:consumer
```

## Redaction (`@hobo/core/redaction`)

The one redactor for provider text (an API error body, CLI output, an
apiserver Status, a host fault). Every provider and pack that puts such text in an error message, a log
line or a receipt redacts it here, so the shapes and their bounds exist once.

A leaf package: it imports no HoBo package, and only the packages that redact
provider text depend on it. It lives outside `@hobo/core` so that a change to a
redaction shape runs the suites that redact, not every dependent of core.

| Export | What |
|---|---|
| `@hobo/core/redaction` | `redactProviderText`, `createProviderRedactor`, `redactMatches`, the shared shapes and detectors (`SHARED_PATTERNS`), `LONG_TOKEN_RUN_PROFILE` (the profile of every provider whose own rule was a long token run), and `KEPT_LOCATOR`, what it keeps on purpose |

The harness that holds it linear and never weaker than the copies it replaced
(`linear-time`, `linear-sweep`, `redaction-differential`) is test-only, in
`@hobo/redaction-test-harness`, which every caller takes as a devDependency.

### Provider redaction

`@hobo/core/redaction` is the one redactor for provider text. `redactProviderText`
replaces the shared credential shapes (private key, JWT, bearer token —
including a scheme glued into a longer word, `token%3DBearer …` —, an
`Authorization` header in any scheme, `Basic` and `Token` credentials,
connection strings, URL credentials, secret-named keys, prefixed keys) with
`[redacted]`, turns control characters into spaces, and cuts to `maxLength`; it
searches the first `REDACTION_WINDOW` (8192) characters, or four times
`maxLength`, plus the rest of the run of non-whitespace the cut falls in, and
marks a longer text cut.

Every shape searches the same text, and the spans they match are merged and
replaced once (`redactMatches`): searched in turn over a text being rewritten,
one shape's match cut short a run another needed whole, or took another's name.
Each is searched twice, as the text came (a control character is not
whitespace, so `Bearer abcd\u0007SECRET` is one credential) and with control
characters as spaces (so `PASSWORD\u0000=…` is found); flattening puts one
character for one, so both searches' spans are in the same text. A shape's
search resumes at the last run of a match, so a match that starts inside it is
still found (`**Token**: api_key=**Token:** …`); the runs before it are not
read again, so each character is read at most twice.

`createProviderRedactor(profile)` adds a provider's own `patterns` and generic
`fallbacks` (a long-opaque-run rule), spans to `keep` whole, full
percent-decoding (`decodePercentFully`, one pass), and whitespace collapsing.
The whole text is searched with each kept span masked by a run character no
shape's class holds, so a value glued to a kept digest (`password=sha256:…-x`)
is still a key and its value; a kept span a credential span reaches is
redacted with it. A pattern is parsed by `redactionPattern`, which refuses one
that is not global or is sticky.

Some rules the shapes hold, each with a test:

- A private key is found in code (`keySpans`), with one pass for BEGIN lines (in
  any case) and one for END lines (written as keys write them: a `-----end …`
  line in a body ends nothing, as no redactor this replaced ended on one). It
  runs from its BEGIN line to the last END
  line before the next BEGIN, when that line starts a line (after whitespace,
  the start, or an escaped `\n`), with the rest of that line's run. With no
  such END line, or one another shape's match ran over (`Bearer -----END …`),
  it runs to the next BEGIN line or the end: a `-----BEGIN` that starts no
  BEGIN line (`-----BEGINx`) does not stop it. A label is anything up to the
  next `-`. A BEGIN line is also one that appears only once the other shapes'
  matches are taken out, as each redactor this replaced took them out first
  (`-----BEGIN eyJ…-x… PRIVATE KEY-----`, a JWT with a `-` in the label): the
  text is searched again with the matches masked, and with the keys found
  masked (whole, and body only), until no new BEGIN line appears, each found
  one a key of its own. A text that nests more than eight such lines is
  redacted from the first of them to the end. `PRIVATE_KEY_PATTERN` on its own
  takes BEGIN to the next BEGIN.
- A JWT is an `ey` header and two segments of ten or more (`JWT_PATTERN`), or an
  `eyJ` one of eight or more and three segments (`JSON_JWT_PATTERN`, also
  `SIGNED_JWT_PATTERN`); `my-eyewear-store.myshopify.com` is neither. It is
  searched from the start of its run and redacted from its `ey`: the word
  before a hyphen is kept (`token-[redacted]`), as #1773 keeps it.
- `Basic` or `Token` and a credential of eight characters or more with a digit,
  a symbol or mixed case; a word in prose (`Token required`, `Basic
  authentication`) is not one.
- A URL with a user is a credential, with or without a password and with or
  without a scheme: a token is often the user (`https://ghp_…@github.com/…`,
  `Token ://…@host`).
- A locator (`hobo-token://…`, `hobo-secret://…`, `secret://…`, `env://…`) is a
  reference, not a secret, and is kept, as a key's value too, only in the
  grammar the code that issues locators writes (`src/locator.ts`, after
  `parseSecretRef` in `@hobo/bindings`): an authority and at least one path
  segment of unreserved URI characters, an optional `#field`, or `env://` and
  a variable's name. It ends at the end of its run, after closing quotes or
  brackets, or at an escaped `\n` or `\r`. Whatever is glued after it (a
  line break's escape and the next line, a zero-width or direction mark) is
  redacted and the locator kept; a value that is not in the grammar at all
  (`secret://locSECRET`, a control character in the run) is redacted whole.
  Only those schemes: `password://…` and `api-key://…` are a key and its value.
- A secret-named key (`token`, `secret`, `auth`, `authorization`, `session`,
  `password`, `api_key`, `secret_key`, `access_key`, `private_key`, …) whose
  value ends in a separator, or has one after it (`api_key=password: …`,
  `token=Token =…`), takes the run after it too, and the one after that while
  each does (`api_key=a,password= b= SECRET`).

`JWT_DETECTOR` and `PRIVATE_KEY_DETECTOR` are the same shapes for guards that
refuse instead.

No shape is searched with both the `i` and `u` flags. Under `iu` a pattern
folds case the Unicode way, so `[A-Za-z]` and `\w` also hold `ſ` (U+017F, a
long s) and `K` (U+212A, the Kelvin sign): a look-behind that refuses a start
after a letter then refused one after `ſ` too, and `ſghp_…`, `Ksk_live_…` and
`ſBearer …` went unredacted. The shapes use `i` alone, which folds ASCII only;
a body class that should hold every letter the old `iu` copy held lists `ſ` and
`K` itself (`[\u017F\u212AA-Za-z0-9_-]`), and the look-behind that says where
its run starts holds the same class: one that left them out let every position
inside a run of `ſ` start a match (`ſ` repeated 64k times took 46 s). A run
that starts with `ſ` or `K` before a credential keeps the credential: a
prefixed key takes the letter with it, and a JWT keeps it as its lead. The
one shape that needs `u` (the secret-named key, for `\p{Cc}`) spells its words
in both cases with `anyCase` (`token` is `[Tt][Oo][Kk\u212A][Ee][Nn]`) instead
of setting `i`.

### Tests

`test` runs the fast tier, in four files so they run in parallel:

- `provider-redaction.test.ts`: what each shape redacts and keeps, the window,
  profiles and decoding, and every leak rounds 1 to 4 found as a fixed input;
- `regressions.test.ts`: every hostile input a review found a quadratic search
  on, screened once each against a linear scan (`test/adversarial.ts`,
  `assertInputLinear`), and round 5's leaks;
- `detectors.test.ts`: the shared detectors held to the ones they replaced, on
  20k texts each;
- `long-token-profile.test.ts`: `LONG_TOKEN_RUN_PROFILE`, the profile six
  providers share, held to the two-line rule it replaced on 5k texts, once here
  rather than in each provider.

`test:deep` runs `*.deep.test.ts`: every shared shape and detector swept over
its own classes, fragments, repeated pieces and periodic texts, the whole
redactor's growth on each hostile input, a megabyte of each searched whole, the
negative controls the sweep must catch, the detectors at 150k texts, and the
long-token profile at 50k texts on three seeds with its growth and sweep.

### Architecture

The package is pure functions over strings: it has no commands and emits no
events, runs no actors, and keeps no event store, projections or materialized
views, snapshots, or read stores. Its one boundary is a function call, recorded
in `contracts/pacts/provider-redaction-boundary.pact.json` as an in-process
library that owns no service boundary.

Parse, don't validate: `redactionPattern` parses a `RegExp` into the derived
type `RedactionPattern` (global, not sticky) or refuses it, and every function
that searches takes the parsed type, so an unparsed pattern cannot reach a
search.

### Data models

`data-models/provider_redaction.proto` describes a provider's profile as data:
its pattern sources and options. `data-models/provider_redaction.cue`
constrains it. The TypeScript types hold `RegExp`s, which a record cannot, so
they are not generated from the proto.

### Commands

```bash
pnpm exec turbo run build test --filter ./packages/core
pnpm exec turbo run build test:deep --filter ./packages/core
```
