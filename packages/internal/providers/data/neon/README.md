# @hobo/data-neon

Neon PostgreSQL as HoBo products: an account-owned project and an anonymous
claimable database. Both expose the `data.postgres/v1` capability.

## Claimable databases

`neon.claimable-postgres/v1` uses
[Claimable Neon](https://neon.com/docs/reference/claimable-neon) at
`https://claimable.neon.tech/v1`. It needs no Neon account:

1. `POST /agent/identity` registers an anonymous identity and creates a project.
   The `ref` you pass becomes the project's `source`.
2. `POST /oauth2/token` exchanges the identity assertion for an access token.
3. `GET /projects/{id}/credentials` returns the connection string and the expiry.

Neon deletes an unclaimed project at the expiry it reports, 72 hours after
creation today. To keep the project, claim it before then.

This package has run only against offline fakes. No test or development run has
created a Claimable Neon project.

## Account-owned projects

`neon.managed-postgres/v1` declares a Neon organization, AWS region and finite
per-project compute, transfer, write and storage quotas. The resolver requires a
scoped provider credential, an independently verified Broker hold and quote,
permission and quota evidence, an inspectable durable mutation journal, an
immutable native-identity repository, and create-only secret custody. It does
not infer spending authority or capacity from the declaration.

The resolver uses the Neon Management API on `console.neon.tech`. A project
create is sent at most once: an unresolved response with no recorded native
identity remains blocked. The creation claim and identity record are keyed by
the logical resource and deployment incarnation, so changing a retry key cannot
allocate a second project. A host must declare the `neon-managed-logical/v1`
identity namespace only after verifying that the scope has no earlier
experimental operations, or migrating their identity records and journal
claims under an exclusive fence. Unresolved outcomes remain blocked; migration
is not automated. The durable journal must use the mutation ID as its unique
key and reject a changed request digest, rather than treating the two fields as
a composite key. A recorded result is read back against the exact
organization, region, quotas, direct endpoint and database. The direct session
uses hostname-verified TLS and checks PostgreSQL identity, write permission and
`LISTEN`/`NOTIFY`. Malformed credential encodings are rejected before the
session or secret-store write. It requires SCRAM channel binding — the probe
attests the session's negotiated SASL mechanism, not the server's offered
mechanism list — and refuses a server that negotiates anything other than
SCRAM-SHA-256-PLUS, or that offers only ordinary SCRAM, MD5, or trust
authentication. The owner connection
URI preserves `channel_binding=require` in management-only custody,
while the resolver returns only its reference. The owner is not a workload
credential: until a separate restricted login is provisioned and independently
verified, the outcome remains pending and does not expose a PostgreSQL Junction
binding. A future management consumer must enforce the same channel-binding
requirement; passing the URI alone to node-postgres does not enforce it. Neon
must store its role password to support recovery of the provider-generated
password. A separately provisioned restricted workload credential must use the
approved secret store rather than an environment variable.

`observeNeonManagedPreflight` makes only provider metadata GETs and does not
open a database session. Its account plan and project count do not prove create
permission, a quote, remaining capacity or database availability. The product's
selection candidate starts with conformance, custody and signed evidence
unverified. A production host must enroll its actual repository, secret store,
provider credential and budget authority, provision and verify the restricted
runtime role, connect a separate Neon Yard through a verified Junction, and
observe the workload before claiming readiness. Two
Neon projects share a provider failure domain even if their project quotas are
separate.

The managed API and quota behavior are documented at
<https://neon.com/docs/reference/api/projects/create-project> and
<https://neon.com/docs/introduction/plans>. On the Free plan, exhausting
compute or transfer suspends the database until reset or upgrade; this product
alone does not provide high availability.

## Product

| Facet | Value |
|---|---|
| Provider | `neon` |
| Product / definition id | `neon.claimable-postgres/v1` |
| Capability profile | `data.postgres/v1` (**native**) — therefore `data.relational/v1` by refinement |
| Runtime models | `wasm`, `oci`, `vm_iaas`, `paas`, `serverless_faas` |
| Bootstrap | public anonymous, claimable |
| Claim boundary | **resource** (one Neon project), never the account |
| Claim atomicity | `single-resource` |
| Binding profiles produced | `binding.postgresql/v1`, `binding.neon-serverless/v1` |
| Migration profiles | `migration.postgres.pg-dump/v1` |
| Expiry | **provider-reported** `expires_at`; this package never computes a local 72-hour timer |
| Limits | 100 MB storage and 1 GB transfer, Postgres 18, `aws-us-east-2` |
| Sponsor exposure | 0. There is no account to bill |

A relational-only product (Cloudflare D1) satisfies `data.relational/v1` and
**never** `data.postgres/v1`; `test/selection.test.ts` pins that asymmetry with
the real `selectCapabilityImplementation`.

## Verified against official documentation

| Source | Checked | What it says |
|---|---|---|
| <https://neon.com/docs/reference/claimable-neon> | 2026-12-26 | The registration, token, credentials and claim calls; the claim states `pending`, `accepted` and `reconciled`; the error codes; Postgres 18, 72 hours, 100 MB storage and 1 GB transfer |
| <https://neon.com/auth.md> | 2026-12-26 | The same calls for an agent without an account; the default region `aws-us-east-2`; the old connection string stops working when a claim starts |

`scripts/ci/data-models/provider_evidence.cue` records quotes from both pages,
including every endpoint this driver calls. The scheduled provider-evidence
check fails when a page drops one of them.

### Not documented, and treated as unknown

Unknown is modelled as *absent*, because an absent structured capability fails
a `required` feature gate while an optimistic one passes it.

- **`extensions`**, **`maxConnections`** and logical replication are not
  documented for an unclaimed project, so this package claims none of them.
- **`preparedStatements: true`** covers the *direct* endpoint. Neon does not
  document prepared statements through the `-pooler` endpoint here.
- **Rotating or revoking the database password on request** is not documented.
  Neon does both only when a claim starts, so `supportsRotation` and
  `supportsRevocation` are `false`.
- **The endpoint host after a claim** is not documented, so
  `continuity.endpoint` is `changed`.
- **Price.** The pages state limits but no price. An unclaimed project has no
  account to bill, so HoBo records a marginal price of 0.

## Claims

A claim moves the whole project to a Neon organization the owner chooses.
`driver.issueClaimLink(record)` returns a link that works for 15 minutes. Each
call cancels the previous unused link. HoBo returns the link and stores it
nowhere.

When the owner continues to Neon, Neon revokes the project key, the access
tokens and the database password. **The connection string HoBo holds stops
working.** Get the new one from the Neon organization that owns the project, and
save it in place of the old one.

| Neon reports | Claim state | `verifyClaim().complete` |
|---|---|---|
| no transfer started | `unclaimed`, or `expired` after the expiry | `false` |
| `pending` or `accepted` | `claiming` | `false` |
| `reconciled` | `complete` | `true` |

After `reconciled`, Neon refuses the saved identity. A later client read then
fails with `CLAIM_NOT_VERIFIED` and says where to get the new connection string.
When a transfer starts, the lease expires or Neon refuses the identity, the
resolver reports `ready: false` without a binding. The last known endpoint
identifies the project but provides no evidence of continued access.

The plan has one blocking action, `neon.claim.transfer-to-account`, and one that
does not block, `neon.claim.save-new-connection-string`. Selection metadata
matches: `creatorAuthorityAfterClaim: "absent"`,
`continuity.credentials: "rotated"`, `claimActionCount: 2`.

## Safety properties

- **No global `fetch`.** Every HTTP call goes through the injected
  `NeonTransport`. `createFetchTransport({ fetchImpl })` takes fetch as a
  required argument; `createGuardedTransport` enforces HTTPS, the
  `claimable.neon.tech` host allowlist, the `/v1/` path prefix, no userinfo, no non-443 port, a
  bounded body (64 KiB default), a bounded timeout (15 s default), and **refuses
  to follow redirects** rather than chasing a `Location` to another origin.
- **Public serialization requires private custody.** The
  connection string and the identity assertion are deposited through
  `SecretCustodyPort`. The identity assertion controls the project until someone
  claims it. Native SDK records remain privileged: the project ID and endpoint
  metadata can identify a capability. The async
  `toProvisionReceipt` and `toProviderFacts` require custody, a private host HMAC
  key deriver, and a tenant/account/deployment scope. Their v3 projections carry
  opaque identities and custody locators; they refuse missing custody, invalid
  locators, native capability material, and credential-shaped output. Keep the
  native client idempotency journal inside the private custody boundary.
- **Idempotency and adoption.** A create is attempted at most once per
  idempotency key. The identity is saved before the first read, so a failed read
  never loses the project. A repeat call with a saved identity **observes**; a
  repeat call after an unresolved attempt raises `PROVIDER_OPERATION_AMBIGUOUS`
  and creates nothing. There is no account to find an orphaned anonymous
  project in, so duplicating one is worse than failing.
- **Ownership is not self-asserted.** `verifyOwnership()` returns
  `verified: false` when the only evidence is the provider's own control plane.
  Supply an `OwnershipProbePort` for an independent data-plane check.
- **Migrations never touch a shell.** `pg_dump`/`pg_restore`/`psql` are argv
  arrays handed to an injected `ProcessRunner`; credentials travel in libpq
  environment variables and SQL travels on stdin. A database named
  `neondb"; rm -rf / #$(id)` lands as exactly one `--dbname=…` element, which
  `test/migration.test.ts` asserts.
- **HoBo does not delete.** Neon documents `DELETE /projects/{id}`, but this
  package does not call it. An unclaimed project expires by itself.

## Parse, don't validate

Nothing in this package re-checks a value it already accepted. Untrusted input
crosses one parser and comes out as a **derived domain type** that cannot hold
the bad case:

- `parseNeonRegistration`, `parseNeonAccessToken`, `parseNeonCredentials`,
  `parseNeonClaimProgress` and `parseNeonClaimCode` each read one response. A
  body that is merely *close* is a `PROVIDER_CONTRACT_CHANGED`, not a
  partially-trusted object. They read each field as an own property only.
- `parseNeonIdentity` restores the identity that custody holds. It refuses a
  damaged one before any request.
- `parsePostgresConnectionUri` is the only thing that ever looks at a connection
  string. It yields a host, port, database name, and a plaintext secret that is
  handed to custody inside the same function scope; downstream code receives a
  `SecretRef` and has no way to ask for the material. Query parameters are
  returned through `Object.fromEntries`, so a `__proto__` parameter stays data.
- `endpointsFor` / `toDirectHost` produce `NeonEndpoints`, whose hosts are bare
  hostnames by construction, so no later code path has to remember to strip a
  scheme or userinfo.
- Claim state is a union (`unclaimed | claiming | complete | expired`), not a
  boolean plus a comment.

`data-models/provider_neon.proto` is the wire view of these shapes, and it is
compiled: `pnpm run codegen` generates `src/_generated/provider_neon_pb.ts`, and
`NeonClaimAction`, `NeonClaimPlan`, and `NeonProvisionReceipt` are each a
`DomainView` (`src/wire.ts`) of their generated message rather than a
hand-written parallel interface. A view names only what it refines — the claim
vocabulary, the literal claim boundary, optional locators that stay absent
instead of becoming `""`, epoch milliseconds as a JSON-safe `number` — and
inherits the rest, so renaming a proto field is a compile error here rather than
silent drift. `data-models/provider_neon.cue` carries the invariants the parsers
enforce (project id form, a connection string only while unclaimed, at least two
claim actions, locator-shaped secret refs).
The public schema test vets real records with the pinned cue v0.18.0 that
`cueBinary()` from `@hobo/repo-root` resolves (`HOBO_CUE_BIN`, then the `.tools`
cache, then `PATH`) and fails when it is missing; it no longer falls back to
whatever `cue` is on `PATH`. The channel-binding test runs the probe in process
against `test/postgres-session-server.ts`, a loopback TLS server that speaks
enough of the PostgreSQL protocol to check the client's SCRAM proof and its
channel binding, report a session identity and deliver notifications.

## Event architecture

This package is a strategy leaf: it holds no reducer, no stream, and no store.
Its job is to turn one provider interaction into facts the claim plane can make
durable, and the durable machinery lives in `@hobo/claims` and
`apps/cli/src/claim-plane.ts`.

The flow for one claimable database:

1. A **command** from the claim family — `ReserveGuestLease`,
   `RecordProvisionedSubject`, `ObserveClaimItem`, `VerifyOwnership`,
   `RotateCapabilityBinding`, `ExpireGuestLease` — is what a caller issues.
   `driver.provision()`, `observe()`, and `verifyOwnership()`
   are the effectful halves those commands invoke here.
2. `await toProviderFacts(record, publicSerialization)` returns this package's observations
   (`provider.neon.database.provisioned` / `.adopted` / `.observed`,
   `provider.neon.claim.completed`,
   `provider.neon.lease.expired`). They are locator-only facts, not durable
   events: the claim coordinator **actor** (`reduce` in `@hobo/claims`) is what
   turns them into the **events** `GuestLeaseReserved`,
   `ProviderSubjectProvisioned`, `ClaimStatusObserved`, `OwnershipVerified`,
   `CapabilityBindingRotated`, and `GuestLeaseExpired`.
3. `applyClaimCommand` appends the command and those events to the durable
   **event store** on the `claim:<deploymentRef>` stream under an optimistic
   `expectedSeq`, after `assertNoSecrets` has rejected any payload carrying a
   claim URL or a credential.
4. `rebuildClaimState` folds the stored command journal back into a
   **snapshot** (`ClaimPlaneSnapshot`, carrying the store sequence it was folded
   at), which is what the next append fences against.
5. `claimStatusView` is the **projection** over that snapshot — the claim-bundle
   **materialized view** with per-item deadlines and outstanding obligations —
   and it is the **read store** `hobo claim status` renders. Nothing in it is a
   Neon credential; it holds refs, hostnames, states, and instants.

## Error codes

`NeonProviderError.code` is one of `PROVIDER_RATE_LIMITED`,
`PROVIDER_AUTH_FAILED`, `PROVIDER_CONTRACT_CHANGED`,
`PROVIDER_OPERATION_AMBIGUOUS`, `PROVISIONING_CONFLICT`,
`LEASE_EXPIRED`,
`CLAIM_EXPIRED`, `CLAIM_NOT_VERIFIED`,
`MIGRATION_FAILED`, `SECRET_CUSTODY_UNAVAILABLE`. Messages are redacted at
construction.

## Usage

```ts
import {
  createFetchTransport,
  createInMemoryIdempotencyStore,
  createNeonClaimableDatabaseDriver,
  createNeonClient,
  toProvisionReceipt,
} from "@hobo/data-neon";

const client = createNeonClient({
  transport: createFetchTransport({ fetchImpl: fetch }),
  store: createInMemoryIdempotencyStore(),
  clock: () => Date.now(),
});

const driver = createNeonClaimableDatabaseDriver({ client, custody, clock: () => Date.now() });

const record = await driver.provision({
  ref: "my-app",
  idempotencyKey: "my-app:database:0001",
  resourceRef: "hobo://yard/demo/data/main",
});

console.log(await toProvisionReceipt(record, publicSerialization));
```

`provision()` creates a real project. Use a durable idempotency store outside
tests.

The host supplies `publicSerialization = { custody, deriveOperationKey, scope }`.
Create `deriveOperationKey` with `createClaimableOperationKeyDeriver` from
`@hobo/core` using a privately stored, version-pinned key of at least 32 random
bytes. Retain that key version and the same scope across restart; use a new
`scope.scopeId` for each deployment incarnation. Do not derive the key from a
public name or anonymous credential placeholder. Public `resourceRef` values
are scope-bound hashes, and `opaquePhysicalId` also depends on the private key.
The native identity, project ID, endpoints, and optional binding are
available only by resolving their custody references in an authorized host.
The serializer has no public deterministic fallback.

## Tests

Fully offline; every fixture uses obviously fake values
(`ep-fake-000000…aws.neon.tech`, password `REDACTED`).

The claimable-database tests answer every `claimable.neon.tech` request from
`contracts/provider-neon-boundary.pact.json` through `@hobo/testing-core`
`pactBackedTransport` (`neonApi` in `test/harness.ts`). The pact is written by
hand from Neon's documentation, not captured from or verified by Neon. A
`PactLifecycle` picks which recorded interaction answers each call: unclaimed,
pending, accepted, reconciled, a refused identity, or an ambiguous create.
Timeouts, dropped connections, 429s and 5xx reads come from `chaosTransport`
faults over the same pact, and each test fails if a request matched no
interaction or broke its recorded path, headers or body. Only hostile bodies and
transport-guard cases (redirects, oversized bodies) use the hand-written stub.

The managed Postgres tests (`test/managed-postgres.test.ts`) answer every
`console.neon.tech/api/v2` request from
`contracts/provider-neon-management.pact.json` through `pactBackedTransport`.
That pact is hand-authored from the Neon API reference
(<https://neon.com/docs/reference/api/projects>), not captured from or verified
by Neon. It records the organization read, an empty and a one-project
inventory (a final page carries no `pagination.cursor`), the project create
with its documented `201` body, and the project, branch, endpoint, database
and direct connection URI reads. A second deployment creates a second project
with its own provider-minted ids. A `PactLifecycle` moves the inventory from
empty to one project when the create answers, and each test fails if a
request matched no interaction or broke its recorded path, headers or body.
Hostile answers (a changed quota, a foreign owner, a missing organization
field, another host or an extra connection parameter in the URI, a dropped
create response) are edits of the recorded responses made in the test.
The concurrent-create test holds the second attempt's journal claim until the
first attempt has claimed, because the pact records only the first attempt's
project name; the resolver refuses whichever attempt claims second.

```bash
pnpm --filter @hobo/data-neon run build
pnpm --filter @hobo/data-neon run test
```

Run both commands after changing the generated boundary models or driver.

Gates protecting this package: TypeScript (`strict`,
`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`), the Pact-shaped
boundary contract in `contracts/provider-neon-boundary.pact.json`, the
protobuf + CUE boundary shapes in `data-models/`, and the credential scan in
`test/no-secret-leak.test.ts`.

The package `typecheck` covers every file under `test/`.

## Hosting budget execution

Claimable Neon documents no server-side idempotency key. A production
`IdempotencyStore` must implement atomic `claim(record)` and persist the claim before
network I/O. Concurrent losers observe or refuse; they do not create a second project.
The included in-memory store provides local CAS for tests and single-process use.
A seed with two records for one key throws `DuplicateKeyConflict` (`@hobo/core`)
instead of keeping the last.
After a 5xx response to a create, the project may already exist. Even if the
response names a known error such as `project_claimed`, the store keeps the key
in flight so a restarted client cannot create a second project.
Reads honor `Retry-After` using the injected
clock, and the fetch adapter uses core's streaming byte cap and total deadline.

This is a data dependency. Provider status and a successful `pg_dump` do not prove
application write fencing or a safe reverse migration. Hosting moves keep it pinned
unless the app's Trails protocol supplies ownership, checkpoint and checksum evidence.

`createNeonClaimableResolver` composes the actual claimable driver with the
shared resolver protocol. Supply a durable CAS resource repository and mutation
journal, tenant/account/deployment-incarnation scope, clock, and secret custody.
The provider idempotency key derives from that entire scope and the logical
resource; a reused author key cannot adopt another deployment's database.
Reads use the actual provider GET
and pin the original physical id and endpoint. The project identity and
serialized capability bindings enter custody; persisted outcomes contain
locators only. The resolver offers no verified delete. Its native expiry is
recorded, while retirement and final usage remain separate observed conditions.

## Alchemy stacks

`@hobo/data-neon/alchemy` declares a Neon project, a stage branch (`main` for
`prod`/`production`, protected; `preview-<stage>` otherwise) and an optional
role with `declareNeonPostgresStack`. The package root does not load Alchemy.
