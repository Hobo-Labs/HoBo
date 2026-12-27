# @hobo/cloud-azure

The Azure `CloudProvider` (HOBO-712): Container Apps, Cosmos DB, Blob
Storage, PostgreSQL Flexible Server, Service Bus, and Cache for Redis behind
HoBo's agnostic ports — the Azure row of the cross-cloud equivalence table
shipped as this provider's default Resource Definitions. This is the cloud
the design's worked example names (`defaultProvider: azure({ region:
"eastus" })`).

| Port | Azure service | Resource class |
|---|---|---|
| `compute` | Container Apps | `azure:container-app` |
| `kv` | Cosmos DB (Table) | `azure:cosmos-table` |
| `objectStore` | Blob Storage | `azure:storage-blob-container` |
| `database` | PostgreSQL Flexible Server | `azure:postgres-flexible-server` |
| `queue` | Service Bus | `azure:servicebus-queue` |
| `cache` | Cache for Redis | `azure:cache-redis` |

- **Factory** `createAzureProvider({ regions })` (HOBO-87 authoring contract).
- **`.with()` builders**: `azure.with.containerApps / postgres / blob /
  cosmos / serviceBus / redis` — typed, additive, inert for non-resolved
  providers.
- **`realize()`** emits a `hobo.iac-program/v1` program for the primary
  Pulumi lane (`stack: azure/<deploymentId>`), with `binding` outputs so bind
  edges resolve across resources.
- **Keyless creds**: the published auth document pins `svid-federation` via
  Entra workload identity federation (HOBO-110) — `staticSecrets: false` is
  parse-enforced.
- **Cost facts**: declared real list-price magnitudes per SKU with monthly
  free-tier facts.
- Installable into the composed registry with `hobo add azure` (held/approve
  semantics per HOBO-710).

## Verification

```sh
pnpm --filter @hobo/cloud-azure build
pnpm --filter @hobo/cloud-azure test
```

The declaration, default-Yard, shared redaction and Yard event fold tests run the
shared suites from `@hobo/testing-conformance/cloud`, a workspace development
dependency, so turbo builds that package before these tests and impact
selection sees the edge.

## Default Yard catalog (what Azure *can* allocate)

`azureYardSpec()` and `AZURE_DEFAULT_BINDINGS` (`src/default-yard.ts`) declare
the Azure Yard as an **allocatable catalog**: for each capability slot, every
Azure product that could satisfy it. It is not a mapping, not a pool, and not a
selection — a slot commonly lists several alternatives, and which one an app
gets is decided later by capability selection (ADR-0151) against the
requirements the app states.

| Slot | Declared alternatives |
|---|---|
| `web` | Static Web Apps (`web.static/v1`), App Service, Container Apps, AKS (all `web.hosted/v1`) |
| `api` | API Management (`api.http/v1`) |
| `service` | Functions, Container Apps (`service.worker/v1`) |
| `data` | PostgreSQL Flexible Server (`data.postgres/v1`), SQL Database (`data.relational/v1`), Cosmos DB (`data.document/v1`) |
| `kv` | Cosmos DB Table (`kv.key-value/v1`), Cache for Redis (`kv.redis-compatible/v1`) |
| `bucket` | Blob Storage (`bucket.object/v1`) |
| `queue` | Storage Queue (`queue.at-least-once/v1`), Service Bus queue (`queue.fifo/v1`) |
| `topic` | Service Bus topic (`topic.pubsub/v1`) |
| `secretRef` | Key Vault (`secret-ref.locator/v1`) |

Rows are authored through the typed factories in `src/slots.ts` (one factory
per `(slot, profile, productId)` triple, each with its own options interface).
`azureYardSpec({ regions })` returns raw row-shaped data — `{ provider,
regions, bindings }` — because a provider package is a layer-2 adapter and may
not import `@hobo/yards`; that layer-3 package parses these rows into a
canonical set.

## HONEST SCOPE — catalog only, nothing here deploys

This change ships the **catalog only**. There is no HTTP deployment resolver
for Azure in this package (Cloudflare and Vercel are the two providers with
resolvers today), and the `azure.*` product ids the factories emit are **not
registered** in the definition catalog. A Yard built from this spec declares
what Azure *can* allocate; attempting to deploy against it **fails closed at
resolution** — `YARD_BINDING_PRODUCT_UNKNOWN`, or no registered resolver —
until Resource Definitions and resolvers land. Nothing in this section should
be read as evidence that an Azure deployment works.

## Deployment resolvers (ARM) — supersedes the "catalog only" note above

The section above predates this package's `ResourceResolver` layer and is now
correct only for the products in `AZURE_UNRESOLVED_PRODUCT_IDS`. `src/resolvers.ts`
implements convergent Azure Resource Manager resolvers for **seven** of the
sixteen catalogued `azure.*` product ids, over an injected, guarded
`HttpTransport` (`src/transport.ts`). There is still no IaC engine, no state
file, and no plan/apply round trip.

```ts
import { azureResolverRegistry } from "@hobo/cloud-azure";

const registry = azureResolverRegistry({
  subscriptionId: "…-…-…",           // GUID; refused if malformed
  resourceGroup: "hobo-rg",
  resolveCredential: (ref) => host.resolve(ref), // locator in, ARM bearer token out
  pollBudget: 20,                    // long-running-operation polls, bounded
  waitBetweenPolls: (attempt) => host.backoff(attempt), // injected: no clock here
});
```

### Endpoints and pinned api-versions

Every ARM call carries an explicitly pinned `api-version`; `azureArmUrl()` takes
it as a required argument, because ARM refuses a call without one and silently
serializes a *different* resource model for the wrong one.

| Product id | ARM resource id | `api-version` |
|---|---|---|
| `azure.blob-storage/v1` | `…/Microsoft.Storage/storageAccounts/{account}/blobServices/default/containers/{name}` | `2023-05-01` |
| `azure.storage-queue/v1` | `…/Microsoft.Storage/storageAccounts/{account}/queueServices/default/queues/{name}` | `2023-05-01` |
| `azure.service-bus-queue/v1` | `…/Microsoft.ServiceBus/namespaces/{ns}/queues/{name}` | `2021-11-01` |
| `azure.service-bus-topic/v1` | `…/Microsoft.ServiceBus/namespaces/{ns}/topics/{name}` | `2021-11-01` |
| `azure.key-vault/v1` | `…/Microsoft.KeyVault/vaults/{name}` | `2023-07-01` |
| `azure.cosmos-db/v1` | `…/Microsoft.DocumentDB/databaseAccounts/{name}` | `2024-05-15` |
| `azure.cosmos-table/v1` | `…/Microsoft.DocumentDB/databaseAccounts/{account}/tables/{name}` (and its `…/throughputSettings/default`) | `2024-05-15` |
| `azure.cache-for-redis/v1` | `…/Microsoft.Cache/redis/{name}` | `2023-08-01` |
| `azure.container-apps/v1` | `…/Microsoft.App/containerApps/{name}` | `2024-03-01` |

All ids are `/subscriptions/{subscriptionId}/resourceGroups/{resourceGroup}/providers/…`,
and that full id is the `physicalId` every outcome reports — constructed, not
read back, so it is a pure function of (subscription, group, name).

### Parents this package requires but never creates

`azure.blob-storage/v1` and `azure.storage-queue/v1` need `desired.storageAccount`;
`azure.service-bus-queue/v1` and `azure.service-bus-topic/v1` need
`desired.namespace`; `azure.cosmos-table/v1` needs `desired.databaseAccount`;
`azure.container-apps/v1` needs `desired.managedEnvironmentId`.
Each parent is read first and a missing one is a typed refusal naming what to
create. The Cosmos account is additionally checked for the `EnableTable`
capability, because a Table API table cannot exist without it and capabilities
are fixed at account creation — without the check, the table `PUT` fails at ARM
with an error that does not say which of the two resources is wrong. Creating the parent here would mean choosing a globally unique name, a
sku and a region nobody declared — and then owning the deletion question for
every sibling resource inside it.

### Convergence

Every `reconcile()` is read-or-create: `GET` the deterministically named id
(`desired.name`, else `ref.logicalId` — never generated), `PUT` only when
absent, then apply only the mutable deltas. ARM's `PUT` is declarative and
idempotent, which genuinely helps — but *only* because the name is
deterministic, so the second `PUT` addresses the same id as the first. Running
reconcile twice yields the same `physicalId`, one resource, and exactly one
create call. `delete()` reads the resource first and treats 404 as success.
Fields of a parsed ARM response are read as own properties only, and a Service
Bus update carries the observed properties forward on a null-prototype record,
so a property named `__proto__` stays data instead of replacing the prototype.

`"replace"` is never emitted. Immutable drift — Service Bus `requiresSession`,
duplicate detection, partitioning; Cosmos capacity mode; Key Vault tenant; a
Redis tier or its shard count once clustered; any resource's location; a
Container App's managed environment — is reported as a diagnostic for a human,
because correcting it would mean destroying data.

Two refusals in this group are worth naming because they are bill decisions, not
convergence ones. `azure.cache-for-redis/v1` will not choose a `skuName`: every
Azure Cache tier is billed and they differ by an order of magnitude. It *will*
default `capacity` to 0 — the floor of a tier the caller already chose — and say
so in `diagnostics`. And `azure.cosmos-table/v1` writes a throughput only when
it could read the current one: a `PUT` with nothing to compare against would
repeat on every reconcile, so a declared RU with no readable
`throughputSettings/default` is reported instead of written.

### Which resources HoBo may change

ARM's `PUT` also overwrites, so a name match proves nothing. Every resolver marks
what it creates, in the create call, with the `owner` of the request. Before it
updates or deletes a resource it found by name, it reads that mark. A resource
with no mark, or with another owner's, is refused with
`RESOLVER_OWNERSHIP_UNPROVEN`; HoBo neither changes nor deletes it. `read()`
refuses it too when the request names an owner, and only observes when it does
not. To hand a resource to a deployment, set its mark to the value the refusal
names. A request without an `owner` may change only the resource whose id it
already records in `ref.physicalId`, and what it creates carries no mark.

| Product | Proof |
| --- | --- |
| Key Vault, Cosmos DB account, Azure Cache for Redis, Container Apps | `hobo.owner` tag |
| Blob container, Storage queue | `hobo_owner` metadata |
| Service Bus queue and topic | `userMetadata` (API version `2026-01-01`) |
| Cosmos DB table | the id recorded in `ref.physicalId` |

Updates keep the mark and the customer's own tags and metadata: a `PATCH` sends
no tags, and a full `PUT` carries the observed properties forward. Service Bus has
one `userMetadata` string and no tags, so an entity whose `userMetadata` the
customer already uses counts as theirs.

Limits:

- A Cosmos DB table cannot carry a mark. Its schema has `tags`, but
  [Microsoft's recorded service traffic](https://github.com/Azure/azure-sdk-for-net/blob/Microsoft.Azure.Management.CosmosDB_3.9.0-preview/sdk/cosmosdb/Microsoft.Azure.Management.CosmosDB/tests/SessionRecords/TableResourcesOperationsTests/TableCRUDTests.json)
  sends tags on a table and reads none back. If the response to a table create is
  lost before its id is recorded, the retry refuses the table and a person has to
  remove it or record its id. A table that someone deleted and created again under
  the recorded id is not told apart.
- None of these `PUT` operations documents a create-only precondition. A resource
  that appears between the lookup and the create is overwritten.
- A mark can change between the check and the update or delete that follows it.
- Resources created before this rule carry no mark and are refused until someone
  sets it.

### Long-running operations

Most ARM writes do not finish when the response arrives. This package never
reports a `202` as a completed create. `settleWrite()` handles all three shapes
ARM answers with, and every path is exercised by a test:

- `202` + `Azure-AsyncOperation` → poll the operation document to a terminal
  `status`, then re-read the resource.
- `202` + `Location` → poll the location until it answers with the resource.
- `200`/`201` with a non-terminal `properties.provisioningState` → poll the
  resource itself.
- `200`/`201` with a terminal or absent `provisioningState` → already done (a
  blob container and a Service Bus queue have no provisioning phase at all).

Polling is bounded by the injected `pollBudget` and spaced by the injected
`waitBetweenPolls`; there is no clock read and no unbounded loop. When the
budget runs out with the operation still running, or ARM answers `202` with no
operation header, or the operation URL points off `management.azure.com`, the
outcome carries a diagnostic that says **"accepted but it is NOT confirmed
complete"** — it never reads as done. `delete()` has no diagnostics channel, so
an unconfirmed delete *raises* with the same wording rather than returning.

### Credentials

`credentialRef` is a locator (`owner://AZURE_ARM_ACCESS_TOKEN`,
`secret://camp/azure-arm-token`), enforced against the same grammar core's
`parseResolveRequest` uses; a token-shaped value is refused with
`RESOLVER_CREDENTIAL_NOT_A_REF`. The resolved bearer token is written to exactly
one place — the `authorization` request header — and never to a URL, a body, an
output bag, a diagnostic, or a message. ARM error text is redacted
(`redactAzureText`) before it reaches any of those, because ARM echoes request
context that has carried subscription GUIDs and token fragments.

### Products deliberately left unresolved

`AZURE_UNRESOLVED_PRODUCT_IDS` names the seven catalogued ids with no resolver,
and a test asserts the uncovered set is exactly that list. The reasons are on
the declaration in `src/resolvers.ts`; in short: `azure.aks/v1` describes
Kubernetes objects rather than ARM resources; `azure.api-management/v1` is a
30–45 minute operation no deploy-call poll budget can honestly follow;
`azure.postgres-flexible/v1` and `azure.sql-database/v1` need an administrator
login and password in the request body, which a `ResolveRequest` may not carry;
`azure.app-service/v1` and `azure.functions/v1` name no parent plan; and
`azure.static-web-apps/v1` is a coverage gap rather than a design limit — the
ARM surface is convergent, but a Static Web App created without a repository and
repository token is an empty site. A non-convergent resolver is worse than an
absent one, so the absences are declared rather than discovered at deploy time.

### HONEST SCOPE — what is and is not proven

**Proven:** the request and response shapes this package composes and accepts,
against the hand-authored ARM pact described under [Contracts](#contracts) — convergence
(reconcile twice ⇒ one resource, one `physicalId`, one create call), delete and
delete-when-absent, long-running-operation following *and* the honest
unconfirmed report, redaction of provider error text, refusal of non-locator
credential refs, and the pinned `api-version` on every call.

**Not proven:** nothing here has made a live Azure call. There are no real
credentials, no network egress, no subscription and no resource group behind
these tests. The pinned `api-version` values were written from Azure's published
REST documentation and have **not** been verified against the running service.
The guard constrains the request this package composes and the response it
accepts; it cannot prove the injected transport honours `timeoutMs`, refuses a
302 itself, or terminates TLS against the real ARM certificate. Passing this
package's tests is not evidence that an Azure deployment works.

### Contracts

- `contracts/provider-azure-boundary.pact.json` — the HoBo-internal resolver
  boundary (manifest publish, realize, resolve).
- `contracts/provider-azure-arm.pact.json` — hand-authored consumer
  expectations for the Azure Resource Manager calls the resolvers make on
  storage accounts, blob containers and queues, Service Bus namespaces, queues
  and topics, Key Vault, Cosmos DB accounts, tables and throughput settings,
  Azure Cache for Redis and Container Apps. They were written from the
  [Azure REST API reference](https://learn.microsoft.com/en-us/rest/api/azure/),
  the [ARM asynchronous operations guide](https://learn.microsoft.com/en-us/azure/azure-resource-manager/management/async-operations)
  and the [ARM error format](https://learn.microsoft.com/en-us/azure/azure-resource-manager/troubleshooting/common-deployment-errors),
  with a synthetic subscription, tenant and bearer token.

No provider has verified this pact. Each interaction description starts with
the subscription state it belongs to (`key vault hobo-vault absent: …`), and
`test/support/pact-world.ts` builds a `pactBackedTransport` world from one
state's interactions. A `PactLifecycle` moves a resource to present after its
`PUT` and back to absent after its `DELETE`, because the client chooses ARM
resource ids. A long-running operation polls a world in which it is still
running before the world in which it settled. `resolvers.test.ts` asserts
after every test that no call went unmatched and none broke the recorded
headers or bodies, and two negative controls show that a wrong token and an
unrecorded create body are reported. One inline double remains: a resource
read answered with an HTML gateway page, which ARM does not document.

`resolvers-edges.test.ts` replays the same pact. It adds Azure Cache for
Redis states for a running cache, a forbidden read, a create still
provisioning, a `202` with no operation header, an `Azure-AsyncOperation`
that succeeds, fails or stays `InProgress`, a `Location` that answers `202`
before the resource, an accepted delete and a forbidden delete. It also adds
Container Apps states for edge creates, drifted image, cpu, memory and
replica counts, a moved managed environment, a served ingress and an app
still provisioning. The metadata cites the documentation. Some edge tests
rewrite one part of a recorded answer to model what ARM does not document:
an empty, HTML or non-object body, an unwrapped error object, a
`provisioningState` in another casing or a terminal `Canceled`,
`Cancelled` or `Failed` with an error on the resource, an operation document
with no `status`, an operation header in upper case or pointing off ARM, and
a `404` or `204` answer to a delete. The request is still checked against the pact.

`resource-ownership.test.ts` runs `describeResourceOwnership` over the whole
registry against the stateful fake in `test/support/fake-arm.ts`. The fake drops
tags sent on a Cosmos DB table, as the service does.

### Budgeted Container Apps execution

Budgeted execution supplies `artifactDigest`, a complete sha256 reference, and names
its owner in the request's `owner`. The resolver persists them as the `hobo.artifact`
and `hobo.owner` ARM tags and publishes the observed artifact tag as
`outputs.artifactMarker`. `outputs.artifactDigest` is the independently read container
image's immutable OCI digest. Tags do not verify content. Container Apps reject
`desired.ownershipRef` even when the request omits `artifactDigest`. A different artifact
requires a fresh immutable target name. Names must be unique per resource lifetime:
ARM deletion cannot fence a later recreation under a reused name.

`outputs.ready` requires a request with an `owner`, exactly one approved container, no unapproved init containers,
the declared image, CPU, memory, replica bounds and ingress shape,
`provisioningState: Succeeded`, `runningStatus: Running`, and matching
nonempty latest/ready revision names. Explicit CPU, memory, minimum and maximum replica
bounds are required in this mode. A terminal ARM operation alone does not establish
application readiness. Fresh application health remains a separate execution gate.

The resolver guards its own transport and physical/resource identity. A `200` GET
without a resource body is unknown, never absence. Retirement validates ownership and
the source artifact, then requires a scoped absent read after the delete; even `204`
is followed by observation. `test/hosting-lifecycle.test.ts` covers these refusal paths
and capacity drift. Static cost hints are marked `estimate` or `unknown` rather than
being treated as current billing evidence; admission requires scoped bounded quotes.

## Host forms for self-hosted data stores

`AZURE_HOST_FORMS` (`src/host-forms.ts`) states, for compute products this
package already declares, whether each could host a self-managed, stateful,
TCP-served data store such as PostgreSQL: a long-running VM or container, a
persistent volume, inbound TCP, and enough control to run backups. Every facet
is cited to the vendor's documentation with the date it was read. It adds no
product and does not change the published Capability Manifest; it is read by
`assessSelfHostedDataStore` in `@hobo/core`. Cited documentation only — nothing
has been deployed onto these products from this repository. See
[`docs/design/postgres-backend-catalog.md`](https://github.com/Hobo-Labs/HoBo/blob/3e96e0a51e5f0d286cd9639898913ae0d304c8ba/docs/design/postgres-backend-catalog.md).

### Virtual machine and block storage (catalog only)

`virtualMachine()` (`azure.virtual-machine/v1`, slot `service`, `service.worker/v1`) and `managedDisk()`
(`azure.managed-disk/v1`, slot `bucket`, `bucket.filesystem/v1`) are in the default Yard so
the VM-plus-block-storage form can be declared and assessed. They are catalog
only: both ids are in `AZURE_UNRESOLVED_PRODUCT_IDS`, no resolver ships, and
nothing here provisions either. `AZURE_HOST_FORMS` cites the vendor's
documentation for the VM and for the attached volume.

## Ordering

Resolver lists and keys sort with `compareCodeUnits` from `@hobo/core/order`, so their order is the same on every host and locale.
