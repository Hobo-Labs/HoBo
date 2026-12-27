# @hobo/core

Shared kernel for HoBo production packages: the event envelope (`EventEnvelope`, with
CloudEvents conversion via `toCloudEvent`/`fromCloudEvent`), capability grants and
enforcement (`parseCapabilityGrant`, `evaluateCapabilityGrants`, `inferCapabilityUsage`),
the capability-manifest bundle parser, a minimal port container (`createContainer`), and
the typed **port contracts** other packages implement: `EventStore`, `Queue`, `Streamer`,
`VirtualClock`, `ComponentHostPort`, `WrpcLinkPort`, `BindingResolverPort`,
`TrainingEnginePort`, and `EphemeralStatePort` (short-lived TTL/CAS state with
lock and capped-ring helpers; bindings in `@hobo/data-kv` and
`@hobo/data-upstash`).
`TrafficRoutingPort` adds provider-neutral, tenant-scoped multi-backend routing
intent with explicit `full | partial | none` realization and capability notes.

The `@hobo/core/delivery-coverage` entrypoint checks hosting products and
traffic coverage. Providers bind their existing `defineHostingCoverage` export
to one of two rules. Native fallbacks must appear in the provider's offerings.
Portable fallbacks must be distinct and absent from those offerings.
The standard telemetry wrapper measures reconcile, delete and optional read.
Vercel uses the variant that also forwards and measures optional absence checks.
Each provider retains its own product list, refusals and traffic profile.

The `@hobo/core/iac-program` entrypoint checks the Pulumi program header,
unique resource names and output references, including nested inputs.
Kubernetes checks in-memory values. The other seven emitters check the
serialized resource values. Each provider exports its own target and retains
its local program types and guard names.

The `@hobo/core/provider-mapping` entrypoint matches requested features and
builds a port index from each built-in provider's ordered equivalence classes.
Duplicate built-in ports are rejected. Manifest registration retains the first
mapping for each port and reports later mappings as shadowed. Providers still
select their pricing policy, publish their own documents and realize resources.

The `@hobo/core/fetch-pinned` entrypoint is the one download path for
bytes HoBo then executes, extracts or installs. `fetchPinned(url, sha256)`
streams the response, hashes it and returns the bytes only when they match the
pinned digest (bare hex or `sha256:` prefixed); it refuses a malformed pin
before any request, an unsuccessful response, and a body past `maxBytes`, each
as a `PinnedFetchError` with a `code`. `pnpm run standards:check` refuses a
download-then-use that bypasses it or a pinned digest
(`scripts/checks/pinned-downloads.mts`).

The `@hobo/core/loopback` entrypoint is the one DNS-rebinding guard for
HTTP servers that listen on loopback. Wrap the request handler in
`guardLoopbackRequests`. It accepts a Host of `127.0.0.0/8`, `[::1]` or
`localhost` (any letter case, no trailing dot, no userinfo) carrying the
port the request arrived on. Origin must be absent or `http://` plus that
Host. Any other Host gets 421 and any other Origin gets 403, before the
handler runs. A server reached through a tunnel passes the tunnel's public
origin as the second argument; that exact Host and Origin are then accepted
too. `isSameOriginRedirect` checks a redirect target resolves to the
server's own origin. A loopback forward proxy, whose Host names the
destination, wraps its handler in `guardLoopbackProxyRequests` instead: it
answers 400 to any request target that is not an absolute `http` or `https`
URL, which is every request a rebinding page can send. The anti-slop rule `require-loopback-guard` rejects a
loopback `listen` whose `createServer` handler is not wrapped in either guard.

The `@hobo/core/execution-evidence` entrypoint is the one label for where
something ran. `data-models/execution_evidence.cue` keeps two fields apart.
`mode` is `simulation`, `browser`, `emulator` (HoBo stands in for a cloud
service on this computer), `local` (the app's own process or containers on this
computer), `live` or `unknown`. `availability` is `available`,
`credential-required`, `unsupported` or `unknown`; only `live` accepts
`credential-required`. Any availability other than `available` decides the
label. Only `live` accepts a `run`, and a run needs its URL, 40-character revision, target, date and a `passed`
outcome. `executionStatus(evidence, nowMs)` returns the status whose text is in
`executionLabels`. It returns `live-verified` only while the run is less than
30 days old, `live-stale` after that and `live-unverified` without a run or
with a date more than a day ahead of the clock. It
takes only a parsed record. `parseExecutionEvidence` and
`readExecutionEvidence`, which reads anything malformed as `unknown`, are in
`@hobo/core/execution-evidence-schemas`, so a page can label a record without
loading the validators. Dated vendor facts keep the separate 90-day window in
`@hobo/manifest-profiles`.

A `#TestRun` in the same file records one test of one version of an app on one
target. It holds the revision, artifacts by digest, measured resources and a
verdict for each of `probe`, `firstUse`, `backup`, `restore` and `teardown`:
`passed`, `failed`, `never-run` or `not-applicable`. `runStatus(run, subject,
nowMs)` compares it with the target, mode and version you ask about. A run of
another target or mode reads as `never-run`, and a run of another version as
`other-version`. A run passes only when the probe, the first use and the
teardown passed and no step failed, so a server that only answered its health
check reads as `unverified`. So does a run that names no artifact. A pass turns
`stale` after 30 days.
`verifiedLiveRun` turns a passing live run with a URL into the `run` that
`live-verified` needs, and returns nothing for any other run.

The `@hobo/core/reserved-headers` entrypoint is the one strip for headers
that carry HoBo's own authority or configuration. `#ReservedHeaderName` in
`data-models/reserved_header.cue` lists them: every `x-hobo-*` and
`x-forwarded-*` name, `forwarded` and `x-real-ip`, in any letter case.
A router, proxy or host that forwards a caller's request into a more trusted
component calls `stripReservedHeaders(caller)` or
`mintReservedHeaders(caller, minted)` and forwards the `TrustedHeaders` it
gets back. Only these two functions construct `TrustedHeaders`, so a hop
that takes it cannot be handed the caller's own `Headers`
(`test/reserved-headers.type-tests.ts`). A reserved header reaches the
trusted side only when the boundary minted it
(`test/reserved-headers.property.test.ts`).

The `@hobo/core/contained-path` entrypoint joins an untrusted archive member
or request name to a root. `resolveInside(root, member, link?)` returns a
branded `ContainedPath` or throws `PathEscapeError`. It refuses empty names,
NUL, backslashes, absolute paths and `..` segments, follows symlinks already
on disk and refuses any that leave the root, and refuses symlink or hardlink
members whose target leaves the root. Extractors, unpackers and cache
restores call it before writing; the `no-unchecked-archive-join` anti-slop
rule flags joins that skip it.

The `@hobo/core/source-literals` entrypoint is how generators put names and
values into TypeScript, Cedar, shell and YAML text. Each quote function
returns a branded `SafeIdent<Language>` or `SafeLiteral<Language>`:
`quoteTypeScriptIdent` refuses names that are not ASCII identifiers, that are
reserved words, that shadow a global such as `Record` or `Promise`, or that
the caller already uses; `quoteTypeScriptString`, `quoteCedarString`,
`quoteShellString` and `quoteYamlString` escape every quote, backslash,
control, format and line-separator character; `cedarEntityUid` checks the
entity type path. A refusal throws `UnsafeSourceNameError` with its reason.
`test/source-literals.property.test.ts` parses generated fragments with the
TypeScript parser, Cedar's own parser, `bash` and `sh`, and `yaml`, and
checks each is the template with only the expected names in it. The
`anti-slop-codegen/no-unsafe-source-interpolation` lint rule flags
interpolated text that reaches a file write or evaluation without these types.

The `@hobo/core/json` entrypoint holds the JSON boundary helpers that HoBo
packages share instead of carrying their own copies: the `JsonValue`,
`JsonObject`, `JsonBag` and `StringBag` types, tag-based guards
(`isJsonString`, `isJsonNumber`, `isJsonBigInt`, `isJsonBoolean`,
`isJsonObject`, `isJsonArray`) that accept any input, and four conversion helpers.
`parseJsonValue` and `parseJsonObject` return `null` and `{}` on malformed
JSON. `cloneAsJson` and `asJsonObject` serialize their input first and can
throw on cycles or bigint values. Runtime core, OCI, Wasm, KV, Crossplane
and the conformance harness re-export this module. The JSON guard and
helper tests here cover the shared implementation. KV decodes Redis replies
locally, OCI reads the kubectl version and Crossplane parses the cluster
claim. Their package tests cover those boundaries.
`@hobo/core/json-value` exports the same guards typed for an already-parsed
`JsonValue | undefined`.

The `@hobo/core/untrusted-record` entrypoint is the one parser for records
read from JSON, YAML, CUE or protobuf input. `parseUntrustedJson`,
`parseUntrustedValue` and `parseUntrustedRecord` copy own data properties only
into `ReadonlyMap` records and frozen lists, so keys such as `__proto__`,
`constructor` and `toString` stay data. They throw `UntrustedRecordError`
with the offending path for accessors, symbol keys, sparse arrays, class
instances, cycles, non-finite numbers and nesting deeper than 256 levels.
`screenKeys` and `findScreenedKey` apply a key screen at every depth, and
`toNullPrototypeJson` returns frozen null-prototype JSON for code that needs
`JsonObject`. A fast-check property compares every lookup and screen with a
`Map` reference model over nested input that uses those keys at any depth.
The anti-slop rule `no-untrusted-record-member-access` points here.

The `@hobo/core/cue` entrypoint is the runtime behind the parsers that
`hobo-codegen` generates from CUE (`src/_generated/cue/parse.ts`). `cueParser`
wraps a generated validator: `check` returns the deep-frozen copy branded as
`Parsed<"Def", T>` or the violations (`path`, `keyword`, `message`), and
`parse` throws `CueConstraintError` (a `TypeError`). Values JSON cannot carry
(lone surrogates, non-finite numbers, holes, class instances) are refused
before the validator runs. A `Parsed` value can only come from a generated
parser, so a function that takes one cannot be handed an unchecked object.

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

## Residency

A Yard adapter supplies the jurisdiction memberships of its deployment regions.
Pass its map to `evaluateResidency({ constraint, region, catalog })` for a
single decision. Wrap a CLI, placement or migration operation in
`withRegionJurisdictions(catalog, run)` to share the same attestations across
its nested calls. An unknown region produces a `region-unmapped` refusal.

## Decisions

`@hobo/core/decision` is the three-valued verdict policy evaluators and gates
share: `allow`, `deny` or `unknown`. Combine obligations with
`conjunction(outcomes, whenEmpty)`: any deny is a deny, any unknown or `Error`
is unknown, and only a set where every obligation allows is an allow. The
caller states what an empty set means. `evaluateObligation` turns a thrown
evaluation into unknown. `reconcileEntries` compares each entry's absolute
difference with its own tolerance and never sums signed values, so opposite
variances cannot cancel out. Reasons are sorted and deduplicated, so the
result does not depend on order or duplicates; `test/decision.property.test.ts`
checks this and the lattice laws with fast-check.

## Revocations

`@hobo/core/revocation` is the result every revoke, cancel, sign-out or
credential delete returns: `revoked`, `already-gone` or `unknown`. Both ended
kinds carry a `ProviderIssuedId`, which only `providerIssuedId(value)` makes,
so an id invented locally does not type-check as one. Call it on the id the
provider's own response named. `revocationFromStatus(id, status, documented)`
counts only the provider's documented success statuses as `revoked`; the
documented list accepts 200, 201, 202 and 204, so a 404 or 410 cannot be listed
as success, and any status outside the list is `unknown`. Return `already-gone`
only when the provider answered for that id with a record in a terminal state.
`requireAccessEnded(outcome)` throws `RevocationUnconfirmedError`
(`revocation-unconfirmed`) for `unknown`, so a caller that must not report
success without confirmation fails closed. `test/revocation.type-tests.ts`
holds the compile-time refusals.

A parsed `SlotBinding` requires a product, connectivity, or both. The wire
contract refuses a pair of blank identifiers. Core schema tests run the cue v0.18.0
that `cueBinary()` from `@hobo/repo-root` resolves and pass JSON over stdin.

Run `pnpm run test:mutation:core` to mutate the three parse boundaries.
Stryker instruments the three files in place and restores them when it ends,
because its sandbox copy calls a compiler API that TypeScript 7 removed. The
literal regex test reads a copy of the original source made before that, because
instrumentation rewrites its spelling.

## Reading a journal

`DurableEventStore.readAll` returns one page: at most
`EVENTSTORE_LIMITS.maxReadPage` (1,000) events after a position. A page shorter
than its `limit` is the last one.

- To fold a whole journal, or everything after a cursor, use
  `readJournal(store, query)`. It reads every page and refuses a store whose
  positions do not increase.
- To read one bounded page, call `readAll` with a `limit`. The type requires one, so
  a read that forgets the page bound does not compile.
- To implement `readAll` over events you already hold in order, use
  `journalPage(events, options)`. It applies the position, stream, type, tenant
  and lane filters, then the limit.
- To implement it over a query, pass the limit through `parsePageLimit`. It
  refuses a limit the store cannot honor, because a silently shortened page looks
  like the end of the journal.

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
emission belongs to toolchain adapters such as `@hobo/data-drizzle`, which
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
the generic offering resolver. The provider package supplies its own identifier and capability claims. The optional provider catalog in `@hobo/cloud-defaults` maps shipped product ids to their engine and family.
Offering ids cover topology (`replica.multi-region`, `write.multi-writer`,
`ha.failover`), logical replication by direction
(`replicate.logical-publish`, `replicate.logical-subscribe`) and connection
facts (`pool.transaction`, `auth.password`, `auth.identity-token`,
`tls.public-ca`).

Offering resolution negotiates in two ways. `prefer` accepts fallbacks and any
stability or fidelity, and takes the first provider that covers part of the
request. `require` accepts only native offerings with `real` fidelity that are
not `experimental`; a fallback-only, simulated, mocked or camp-only offering
counts as missing. A `preview` offering satisfies `require`, but providers whose
requested offerings are all `stable` resolve first. When nothing resolves,
the remediation lists the qualifying providers for each feature or, if there
are none, the providers that fall short and why.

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
is in `@hobo/cloud-defaults`. See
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

## Freshness windows

`@hobo/core/freshness` is the one freshness check. `isFresh(stampMs, nowMs,
ttlMs, skewMs)` is true when `nowMs - ttlMs < stampMs <= nowMs + skewMs`: a
stamp exactly `ttlMs` old has expired, and a stamp dated up to `skewMs` ahead
of the reader's clock is still fresh. A stamp dated further ahead, any `NaN`,
infinite or negative argument, and any value past the last `Date`
(`LATEST_EPOCH_MS`) make it false, so a future-dated record can never stay
fresh forever. `boundedExpiryMs(nowMs, ttlMs, sourceExpiryMs)` gives a derived
cache, credential or token an expiry no later than the source it came from,
and `0` (already expired) for unusable input. `test/freshness.property.test.ts`
checks both against exact integer arithmetic over generated tuples, including
`NaN` and far-future values. The `anti-slop-hobo/no-unguarded-freshness` lint
rule rejects `Date.now() - stamp` window comparisons outside `isFresh`.

## Scoped overlays of process-global state

`@hobo/core/scoped-overlay` is the one way to override process-global state
for a scope. Saving the old value and writing it back on close is correct only
when scopes close in the reverse order they opened; when two overlapping scopes
close in another order, the first close reverts a value the other still needs.
An overlay keeps one baseline per key, captured when the first open scope
touches that key, and recomputes each key on every open, `set` and `close`: the
visible value is the value of the most recently opened scope that holds the
key, or the baseline once none does. `close()` is idempotent, and `set` on a
closed scope throws `ClosedOverlayScopeError`.

- `environmentOverlay()` overlays `process.env`; `undefined` unsets a key.
- `propertyOverlay(owner)` overlays own properties of an object such as
  `globalThis`, `console`, `Date` or `Math`, and restores each property's
  original descriptor, or removes it when it had none.
- `createScopedOverlay(target)` builds an overlay over any other state.

Both shared overlays live in one process-wide registry, so every caller of
`environmentOverlay()` or of `propertyOverlay(owner)` for one owner composes,
even through two copies of this package. `test/scoped-overlay.property.test.ts`
is an `fc.commands` state machine over random interleavings of open, set, close
and double close. The `anti-slop-hobo/no-lifo-global-restore` lint rule
rejects code that writes a saved value back into process-global state.

## Commands

```bash
pnpm --filter @hobo/core run build
pnpm --filter @hobo/core run typecheck
pnpm --filter @hobo/core run lint
pnpm --filter @hobo/core run test
pnpm --filter @hobo/core run test:contract:consumer
pnpm --filter @hobo/core run test:contract:provider
```

`test` runs the unit suites and both contract directories. The two contract
commands above run one directory each. The consumer suite checks the inventory
and exercises the mock built from `contracts/pacts/core-contract-surface.pact.json`.
The provider suite replays that pact against the reference implementation and
checks that a mismatched schema version fails. Run `test/envelope.test.ts` for
the event parser's input cases.

`test` builds the package first only when run outside turbo
(`scripts/dev/ensure-built.mts`). Under turbo, `test` depends on `build`, so the
test task never rewrites `dist/` while dependent suites import it, because CI
runs several workspace test commands at once and dependents compile against
these declarations while their own tests run.

## Parse, don't validate

Untrusted input crosses named parser boundaries and becomes frozen derived types:
`parseEventEnvelope` → `EventEnvelope`, `parseCapabilityGrant` → `CapabilityGrant`,
`parseCapabilityManifestBundle` → `CapabilityManifestBundle`, plus branded ids like
`ResourceId`, `QueueName`, `TrajectoryId`, and `WireVersion` from their `parse*`
functions. Failures throw typed errors (`EnvelopeParseError`, `CapabilityParseError`,
`QueueParseError`, …) — parse, don't validate. Wire forms live in `data-models/*.proto`
with CUE constraints alongside.

Keys taken from parsed input stay data: slot-binding and resolver property bags,
realization values and secrets keep a key such as `__proto__` or `constructor`
as an own property, and fixed field names are read from parsed records only as
own properties.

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
The routing port carries the ID supplied by each installed adapter. Apply-result
protobuf records write `provider_id` as a string at tag 8.
`parseTrafficRoutingPlanRecord` and `toTrafficRoutingPlanRecord` reconcile the
generated protobuf record/JSON enums with that frozen domain view; protobuf's
absent scalar/list defaults normalize optional `degraded`/`notes` to `false`/`[]`.

`@hobo/core/measure` brands times, money and sizes at trust and money boundaries, with
one parser each, so `NaN`, `±Infinity`, fractions, negatives and unsafe
integers never reach them: `epochMs` and `epochMsFromUtc` (a strict
`YYYY-MM-DDTHH:MM:SS[.fraction]Z` instant, truncated to the millisecond) → `EpochMs`, `durationMs` → `DurationMs`,
`epochMsAfter` → a checked `EpochMs`, `minorUnits` → `MinorUnits` (whole
non-negative minor currency units), and `quantity` / `positiveQuantity` →
`Quantity` / `PositiveQuantity`. Each parser throws `RangeError`; arithmetic
on a brand yields a plain `number` that must be parsed again.

### Input values and keyed collections

`@hobo/core/input` reads environment variables, CLI flags and configuration
values through generated CUE parsers. `readInput(text, check, encoding)` and
`readEnvironment(env, name, check, encoding)` return one of three outcomes:
`missing`, `invalid` (with the CUE violations) or `present` (the branded
value). `readEnvironment` treats an empty variable as missing, like an unset
one. `inputOrDefault(name, reading, fallback)` gives the fallback only to a
missing value and throws `InvalidInputError` for an invalid one, so an invalid
value never takes the default. The `number` encoding decodes plain decimal text
before the check; anything else reaches the integer schema as text and is
refused. `@hobo/core/input` has no runtime imports, so repository scripts can
import it under plain Node type stripping. The shared schemas live in
`data-models/input_value.cue` (`#InputText`: non-blank and trimmed,
`#PortNumber`, `#PositiveInteger`, `#NonNegativeInteger`), and
`@hobo/core/input-schemas` exports their generated checks and, for repository
scripts that run before a build, the three validators behind them.
`test/input.property.test.ts` holds the property that an invalid value never
yields the default.

`@hobo/core/collect-unique` exports `collectUnique(items, key, equivalent)`,
which returns `ok`, `identical-duplicate` (with the repeated keys) or
`conflict` (a `DuplicateKeyConflict` naming the key and both entries). Build a
keyed map from input with it, never with `new Map(entries)`, which keeps the
last of two entries silently. `test/collect-unique.property.test.ts` checks it
over generated lists that contain duplicates. The `hobo/no-input-default-coercion`
and `hobo/no-unchecked-map-entries` Oxlint rules (`tools/oxlint/hobo`) flag
code that skips either helper.

## Ordered values

`@hobo/core/order` gives each ordered domain type one constructor and one
comparator, so a raw string never reaches `sort`, `<` or `localeCompare`:

| Type | Constructor | Comparator | Order |
| --- | --- | --- | --- |
| `Instant` | `instant(ms)`, `parseInstant(isoText)` | `compareInstants` | milliseconds since the epoch; ISO text needs an offset and is converted, so precision and offset never change the order |
| `Sequence` | `sequence(n)` | `compareSequences` | numeric, safe integers only |
| `Semver` | `semver(text)` | `compareSemver` | SemVer 2.0.0 precedence (numeric identifiers compare as numbers, `1.0.0-0` before `1.0.0-alpha`), then build metadata by code unit so only identical text compares equal |
| `KeyTuple` | `keyTuple(...segments)` | `compareKeyTuples` | segment by segment: numbers and bigints by value, then numbers before bigints, then strings by code unit; a prefix sorts first |
| `string` | — | `compareCodeUnits` | UTF-16 code units, the order `Array.prototype.sort` uses |

Each comparator returns `-1`, `0` or `1`, returns `0` only for equal values, and
is reflexive, antisymmetric and transitive. Constructors throw `RangeError` on
values outside the type: NaN or infinite numbers, ISO text without an offset or
naming no calendar time, unsafe integers, and text that is not SemVer.

`@hobo/core/order-laws` checks those laws for any comparator.
`assertTotalOrder(compare, arbitrary, { equals })` runs fast-check over samples
with repeats and fails on a comparator that is not reflexive, antisymmetric or
transitive, returns a non-number, or calls two values equal that `equals`
(deep strict equality by default) separates. It then runs
`assertSortStableAndIdempotent`, which checks that sorting with the comparator
keeps equal elements in input order and that sorting the result again changes
nothing. `fc` is re-exported for arbitraries; the module needs `fast-check`, an
optional peer dependency, and is meant for tests. The anti-slop Oxlint rule
`no-partial-order-comparison` flags the code shapes these types replace.

## Where a user's HoBo state lives (`@hobo/core/hobo-home`)

`resolveHoboHome(env)` is the one rule for the user-level state directory
(keys, stations, journals, downloaded tools): `HOBO_HOME` when it is set and
not blank, else `.hobo` under the user's home. A set `HOBO_HOME` is trimmed, a
leading `~` or `~/` stands for the user's home, and what is left must be an
absolute path: a relative one is refused with `HoboHomeUnavailable`
(`code: "HOBO_HOME_UNAVAILABLE"`) instead of putting state wherever a command
happens to run. The user's home is the variable `os.homedir()` reads (`HOME`,
or `USERPROFILE` on Windows) taken from the given environment, else
`os.homedir()`. There is no temp-directory fallback: `/tmp` is world-writable,
so another local user could create the directory first and receive what HoBo
writes there. When neither the environment nor the account names a home (a uid
with no passwd entry), it throws `HoboHomeUnavailable` saying to set
`HOBO_HOME` or `HOME`. The answer is always absolute: a user's home that is not
(`HOME=.`, `HOME=relhome`) is refused by name too, whether it was needed for the
default or for a `~`, and a `~` with no home to stand for says so. On Windows a
rooted path with no drive (`\foo`) is refused too: it names a different directory
on each current drive.
It is a Node-only subpath and touches no file.

`ensureHoboHome(home)` is the one way a HoBo home is created: owner-only (mode
0700) when it is missing, left as it is when it exists, and
`HoboHomeUnavailable` naming the path when it cannot be made. Only the home
itself is owner-only: a missing parent (`/srv/hobo` for `/srv/hobo/alice`) is
created with the default mode, so a shared parent stays usable by others.
`prepareHoboHome(env)` resolves and creates it; an entry point calls it before
its first write.

## Actor placement evidence

`evaluateActorResolver(requirements, capabilities)` compares an actor's parsed
`ActorRequirements` with what a host family provides and lists every mismatch.
The package exports one `*_ACTOR_CAPABILITIES` constant per family. Each states
what HoBo's own `ActorHost` adapter does, not what the product behind it can do:

| Family | Lease reaches | Durable inbox | Movable in fleet | Region pinned | Tenants |
|---|---|---|---|---|---|
| native | One process | No | No | No | Trusted |
| dapr | One process | No | No | No | Trusted |
| rivet | One machine | At least once, deduplicated | No | No | Trusted, semi-trusted |
| celld | Fleet | At least once, deduplicated | Yes | No | Trusted |

The native, Dapr and Rivet hosts run each actor serially and append events at
once. Native and Dapr hosts grant leases and keep state in one process: a second
process does not see them, and they end with it. The Rivet row assumes a journal
file, which processes on one machine share; an in-memory journal reaches one
process and loses its inbox when that process ends. No `ActorHost` adapter
exists for celld; its row is experimental and describes the intended host.

`deploymentScope` states where the processes that use the actors run. A
deployment wider than the lease is refused with `LEASE_SCOPE`, because two
processes could then hold the same lease. It defaults to one process, so a
caller that runs more must say so. A host whose own lease reaches less far than
its family's passes `hostLeaseScope`; it can only narrow the evidence.

## Proving a resource is HoBo's

A name match is not proof of ownership. `ResolveRequest.owner` identifies the
deployment that owns a resource, and a resolver writes `resourceOwnerMark(owner)`
on what it creates. When it finds an existing resource it calls
`claimOwnership(request, found)`, which returns an `OwnedResource` or throws
`RESOLVER_OWNERSHIP_UNPROVEN` with what it found and what to do about it.

| Evidence on the resource | Result |
| --- | --- |
| The requesting owner, whole or shortened by `resourceOwnerMark` | Owned |
| The mark of another owner | Refused, even when its id was recorded |
| No mark, on a product that can carry one | Refused |
| No mark possible, id recorded by this deployment | Owned |
| The exact generated name `hobo-<mark>` using `resourceOwnerNameMark(owner)` and no other mark | Owned |
| The request has no owner but pins the exact id | Owned |
| No mark, and the operator imported its name with `ResolveRequest.imports` | Owned |

`OwnedResource` has no public constructor. A resolver types its calls as
`AuthorizedCall`, where `DELETE` accepts only an `OwnedResource`, and
`guardMutations` refuses at run time any mutation sent without the authority its
method needs. A `POST` that only reads declares `"observe"`; the guard cannot
tell from the method whether that declaration is true.

`createResolverRegistry` hands out only a `RegisteredResolver`, whose every
operation runs behind `guardMutations`. The type has a private field, so nothing
else can produce one, and a host that takes `RegisteredResolver` cannot call a
resolver whose changes and deletions were not checked.

`imports` hands over a resource that existed before HoBo managed it, and serves a
host that keeps no record between runs. The names come from the operator's
configuration, never from desired state. An import does not override another
owner's mark.

A product that can carry no mark is otherwise proven only by its recorded id. If
the response to its creation is lost before the id is recorded, a retry finds the
resource and refuses it.

A host records the `physicalId` of an outcome and pins it on the next request. A
resolver that only confirmed content it cannot prove is HoBo's, such as an image
digest someone else pushed, sets `unproven: true`. The host must not record that
id, or the next delete would remove another owner's content.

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

### Messaging event names

The `MessagingEvent` stream uses `messaging.PastTenseFact` names.

| Operation | Event names |
| --- | --- |
| Topic and subscription | `messaging.TopicCreated`, `messaging.SubscriptionCreated` |
| Publish and consume | `messaging.Published`, `messaging.PublishDeduplicated`, `messaging.Consumed` |
| Settlement | `messaging.Acknowledged`, `messaging.NegativelyAcknowledged`, `messaging.DeadLettered`, `messaging.DeliveryPermanentlyFailed`, `messaging.DeliveryExhausted` |
| Federation | `messaging.Federated` |

Messaging audit actions use verb names such as `messaging.publish` and
`messaging.consume`.

## Usage events and plan admission

`createUsageEvent` gives every `UsageEvent` a `usageKey`. A durable
`MeteringSink` counts each key once, so a producer that can emit the same usage
twice (a retry, a replay, a restarted projection) passes its own stable key
instead of the random default. `attribution` names the workspace, project,
environment, Camp, Bindle, run, agent and team behind the usage. The customer is
always `tenantId`.

`PlanAdmission` asks whether a tenant's plan covers work before it starts. The
request projects the usage of that work under an `admissionKey`. Usage events
that carry the same `admissionKey` draw down the projection, so work in progress
is not counted twice, and `release` drops what is left of it when the work ends
or never starts. `release` returns whether it freed a held projection. An allowed
decision says whether this call `created` the admission, so a replay does not
release work that is still running. The port holds no plans and no prices.

## Shared budget policy verification

The shared policy evaluator checks scope, funded windows, measured constraints,
and projected integer costs for CI and hosting. Strict admission requires a
native-bound label supplied by the caller; the caller must authenticate that
evidence. Omitted constraints mean none; an explicit non-array constraints
value, including `null`, is refused. The
[verification skill](../../../../.agents/skills/verify-shared-budget-policy/)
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

The `@hobo/core/job` port defines a bounded asynchronous submission request.
A rejection means the request was not submitted; an unknown outcome may have
been accepted and must be reconciled before retry. Attempt identifiers correlate
requests but do not promise deduplication or completion. The bounded
`JobSubmission` model checks dispatch and disclosure under its stated transport
and authorization assumptions; it does not prove an implementation.

The shared delivery coverage suite exercises both fallback rules and verifies
that instrumentation preserves resolver results, typed failures and method
receivers. Provider suites still check each product catalog and traffic profile.

The package `typecheck` covers the checks under `model/`.

## Capability document bundles

`publishManifestBundle` in `@hobo/core/provider-mapping` hashes the capability, auth and cost documents in that order and emits the canonical four files. Execution hosts can add their schema ID to the index.

`publishMappedManifest` combines the selected ports with provider-owned rates, pricing status, regions and authentication settings. For Pulumi resources, `createResourceRealizer` uses the first declared output as the endpoint. A single plan binds provider IDs, while a deployment uses intra-stack references.

An adapter with a recorded review passes `terms` with the vendor's terms URL and the `reviewedOn` date to `publishMappedManifest`, which publishes them in `capabilities.json`. `parsePublishedManifest` and `parseCapabilityManifestBundle` return the parsed `terms` and refuse a link that is not HTTPS, carries credentials or holds characters a URL must percent-encode, and a date that is not a calendar day. The rules live in `#ProviderTerms` (`data-models/capability_manifest.cue`), which generates the `parseProviderTerms` check. A manifest without `terms` still parses. Omit `terms` until someone has reviewed the vendor's page: the date records that review and is not legal approval.

The Yard event fold maps provider-specific signal names, identifier fallbacks and external references into the ordered registration, attestation and readiness events. The provider supplies the inventory defaults and the durable descriptor ID.

`parseTopicSpec` copies string labels from entries, so a label named `__proto__` stays data.

The model checks under `model/` import their runner from `@hobo/model-check`
by package name, not from the repository's `scripts/` through `../`.

## Binary protobuf

Use `@hobo/core/protobuf` for binary application messages. Keep generated
types, construction and JSON conversion in Protobuf-ES. Each fully qualified
message and direction has one implementation. New messages use Protobuf-ES
until a compatible adapter consistently beats it on CPU and elapsed time
with production conversions included. Replace the selection in the same
change as the benchmark evidence. Test default values, nested records,
unknowns and invalid inputs before switching. The protobufjs adapter builds
its field table once per descriptor and requires runtime code generation.

Recorder reads use the same registry even when the schema arrives through
a generic helper. WorkReceipt and WorkLogChunk select protobufjs.
SessionClose keeps Protobuf-ES for exact uint64 values at lower cost.
