# @hobo/cloud-gcp

The GCP `CloudProvider` (HOBO-713): Cloud Run, Firestore, Cloud Storage,
Cloud SQL PostgreSQL, Pub/Sub, and Memorystore behind HoBo's agnostic ports —
the GCP row of the cross-cloud equivalence table shipped as this provider's
default Resource Definitions. Completes the big-three hyperscaler set behind
one negotiation shape.

| Port | GCP service | Resource class |
|---|---|---|
| `compute` | Cloud Run | `gcp:cloud-run-service` |
| `kv` | Firestore | `gcp:firestore-database` |
| `objectStore` | Cloud Storage | `gcp:gcs-bucket` |
| `database` | Cloud SQL PostgreSQL | `gcp:cloud-sql-postgres` |
| `queue` | Pub/Sub | `gcp:pubsub-topic` |
| `cache` | Memorystore (Redis) | `gcp:memorystore-redis` |

- **Factory** `createGcpProvider({ regions })` (HOBO-87 authoring contract).
- **`.with()` builders**: `gcp.with.cloudRun / cloudSql / gcs / firestore /
  pubsub / memorystore` — typed, additive, inert for non-resolved providers.
- **`realize()`** emits a `hobo.iac-program/v1` program for the primary
  Pulumi lane (`stack: gcp/<deploymentId>`), with `binding` outputs so bind
  edges resolve across resources.
- **Keyless creds**: the published auth document pins `svid-federation` via
  GCP Workload Identity Federation (HOBO-110) — `staticSecrets: false` is
  parse-enforced.
- **Cost facts**: declared real list-price magnitudes per SKU with monthly
  free-tier facts.
- Installable into the composed registry with `hobo add gcp` (held/approve
  semantics per HOBO-710).

## Verification

```sh
pnpm --filter @hobo/cloud-gcp build
pnpm --filter @hobo/cloud-gcp test
```

The declaration, default-Yard, shared redaction and Yard event fold tests run the
shared suites from `@hobo/testing-conformance/cloud`, a workspace development
dependency, so turbo builds that package before these tests and impact
selection sees the edge.

## Default Yard catalog (what GCP *can* allocate)

`gcpYardSpec()` and `GCP_DEFAULT_BINDINGS` (`src/default-yard.ts`) declare the
GCP Yard as an **allocatable catalog**: for each capability slot, every Google
Cloud product that could satisfy it. It is not a mapping, not a pool, and not a
selection — a slot commonly lists several alternatives, and which one an app
gets is decided later by capability selection (ADR-0151) against the
requirements the app states.

| Slot | Declared alternatives |
|---|---|
| `web` | Cloud Run, App Engine (`web.hosted/v1`), Cloud Storage site (`web.static/v1`) |
| `api` | API Gateway (`api.http/v1`) |
| `service` | Cloud Functions (`service.worker/v1`), Cloud Run job (`service.batch/v1`) |
| `data` | Cloud SQL for PostgreSQL (`data.postgres/v1`), Cloud SQL for MySQL (`data.mysql/v1`), Firestore (`data.document/v1`) |
| `kv` | Memorystore for Redis (`kv.redis-compatible/v1`) |
| `bucket` | Cloud Storage (`bucket.object/v1`) |
| `queue` | Cloud Tasks (`queue.at-least-once/v1`) |
| `topic` | Pub/Sub (`topic.pubsub/v1`) |
| `secretRef` | Secret Manager (`secret-ref.locator/v1`) |

Rows are authored through the typed factories in `src/slots.ts` (one factory
per `(slot, profile, productId)` triple, each with its own options interface).
`gcpYardSpec({ regions })` returns raw row-shaped data — `{ provider, regions,
bindings }` — because a provider package is a layer-2 adapter and may not
import `@hobo/yards`; that layer-3 package parses these rows into a canonical
set.

## HONEST SCOPE — catalog only, nothing here deploys

This change ships the **catalog only**. There is no HTTP deployment resolver
for GCP in this package (Cloudflare and Vercel are the two providers with
resolvers today), and the `gcp.*` product ids the factories emit are **not
registered** in the definition catalog. A Yard built from this spec declares
what GCP *can* allocate; attempting to deploy against it **fails closed at
resolution** — `YARD_BINDING_PRODUCT_UNKNOWN`, or no registered resolver —
until Resource Definitions and resolvers land. Nothing in this section should
be read as evidence that a GCP deployment works.

## Deployment resolvers (`src/resolvers.ts`, `src/transport.ts`)

The catalog above is no longer the whole story: `gcpResolvers({ projectId,
resolveCredential })` and `gcpResolverRegistry(…)` implement core's
`ResourceResolver` contract for the products in `GCP_RESOLVED_PRODUCT_IDS`,
calling Google's REST APIs directly over an injected, guarded `HttpTransport` —
no IaC engine, no state file. The products with no convergent path ship no
resolver at all and are declared in `GCP_UNRESOLVED_PRODUCT_IDS`.

### Endpoints covered

| Product id | Host | Read | Create | Update | Delete |
| --- | --- | --- | --- | --- | --- |
| `gcp.cloud-storage/v1` | `storage.googleapis.com` | `GET /storage/v1/b/{bucket}` | `POST /storage/v1/b?project=` | `PATCH /storage/v1/b/{bucket}` | `DELETE /storage/v1/b/{bucket}` |
| `gcp.pubsub-topic/v1` | `pubsub.googleapis.com` | `GET /v1/projects/{p}/topics/{t}` | `PUT /v1/projects/{p}/topics/{t}` | `PATCH /v1/projects/{p}/topics/{t}` (mask in the body) | `DELETE /v1/projects/{p}/topics/{t}` |
| `gcp.secret-manager/v1` | `secretmanager.googleapis.com` | `GET /v1/projects/{p}/secrets/{id}` | `POST /v1/projects/{p}/secrets?secretId=` | — (replication is immutable) | `DELETE /v1/projects/{p}/secrets/{id}` |
| `gcp.cloud-tasks/v1` | `cloudtasks.googleapis.com` | `GET /v2/projects/{p}/locations/{l}/queues/{q}` | `POST …/queues` | `PATCH …/queues/{q}?updateMask=` | `DELETE …/queues/{q}` |
| `gcp.cloud-sql-postgres/v1`, `gcp.cloud-sql-mysql/v1` | `sqladmin.googleapis.com` | `GET /v1/projects/{p}/instances/{i}` | `POST /v1/projects/{p}/instances` → Operation | `PATCH …/instances/{i}` → Operation | `DELETE …/instances/{i}` → Operation |
| `gcp.cloud-run/v1` | `run.googleapis.com` | `GET /v2/projects/{p}/locations/{l}/services/{s}` | `POST …/services?serviceId=` → Operation | `PATCH …/services/{s}` → Operation | `DELETE …/services/{s}` → Operation |
| `gcp.cloud-run-job/v1` | `run.googleapis.com` | `GET …/jobs/{j}` | `POST …/jobs?jobId=` → Operation | `PATCH …/jobs/{j}` → Operation | `DELETE …/jobs/{j}` → Operation |
| `gcp.memorystore-redis/v1` | `redis.googleapis.com` | `GET /v1/projects/{p}/locations/{l}/instances/{i}` | `POST …/instances?instanceId=` → Operation | `PATCH …/instances/{i}?updateMask=memorySizeGb` → Operation | `DELETE …/instances/{i}` → Operation |

Operations are polled at `GET /v1/projects/{p}/operations/{op}` (Cloud SQL),
`GET /v2/{operation.name}` (Cloud Run) and `GET /v1/{operation.name}`
(Memorystore).

Memorystore's documented `updateMask` covers `displayName`, `labels`,
`memorySizeGb`, `redisConfig` and `replicaCount`. Of what the binding names,
only `memoryGb` is in that set — `tier` is fixed for the instance's life and a
`redisVersion` move is the separate `upgrade` method, which restarts the node —
so both are reported as drift rather than applied. The size itself is never
guessed: the tier minimum differs (1 GB Basic, 5 GB Standard HA), so a missing
`memoryGb` is a refusal.

**Endpoints deliberately absent** (`GCP_UNRESOLVED_PRODUCT_IDS`):

| Product id | Why there is no resolver |
| --- | --- |
| `gcp.api-gateway/v1` | A gateway needs an `api` + an `apiConfig` + a `gateway`, and an `apiConfig` is immutable — changing the OpenAPI document means minting a *new* config id. `reconcile` would have to invent names to converge. |
| `gcp.app-engine/v1` | A service exists only once a *version* is deployed; versions carry server-assigned ids and the artifact is staged outside this record. There is no deterministically named resource to read before creating. |
| `gcp.cloud-functions/v1` | Deploying requires uploading source to a signed URL minted per call by `generateUploadUrl`. The URL is not deterministic and the source bytes are not in `desired`. |
| `gcp.cloud-storage-site/v1` | The bucket half is convergent, but the product is a *served site*: `cdn: true` also needs a backend bucket, URL map, target proxy and forwarding rule on `compute.googleapis.com`. Shipping the bucket half alone would silently under-deliver the product. |
| `gcp.firestore/v1` | Id, location and mode are fixed at creation, and deletion is gated on an etag plus a delete-protection override this package does not model — only half the lifecycle would be expressible. |

`test/resolvers.test.ts` asserts the set of catalogued products *without* a
resolver is exactly `GCP_UNRESOLVED_PRODUCT_IDS`, so adding a catalog row
without a resolver fails unless the gap is declared.

### Convergence

Every `reconcile()` is read-or-create: GET the deterministically named resource,
create only when it is absent, otherwise prove that HoBo owns it and apply the
mutable deltas. Running it twice
yields the same `physicalId`, one resource and exactly one create call — the
tests assert that per product. `delete()` reads first: an absent resource is
success, so re-running a teardown is safe, and a resource HoBo cannot prove is
its own is refused. **`"replace"` is never emitted**: drift on an immutable field
(a bucket's location, a Cloud SQL region or major version, a secret's
replication) is reported as a diagnostic for a human rather than "fixed" by
destroying data.

Pub/Sub, Secret Manager and Cloud Tasks answer a second create with
`409 ALREADY_EXISTS`. That is used as a convergence signal only *after* a GET
missed and only by **re-reading** and proving ownership of what the re-read
found. A resource somebody else created in between is refused.

### Which resources HoBo may change

A name is not proof. Before a resolver changes or deletes an existing resource
it calls `claimOwnership` from `@hobo/core`, and refuses with
`RESOLVER_OWNERSHIP_UNPROVEN` when the proof is missing. The mark goes into the
create request itself, so a create whose response was lost is recognised on the
retry. `read()` refuses a resource of another owner when the request names an
owner, and only observes when it does not.

| Product | Proof | Written by | Read by |
| --- | --- | --- | --- |
| Cloud Storage bucket | label `hobo-owner` | `labels` in `buckets.insert` | `buckets.get` |
| Pub/Sub topic | label `hobo-owner` | `labels` in `topics.create` | `topics.get` |
| Secret Manager secret | label `hobo-owner` | `labels` in `secrets.create` | `secrets.get` |
| Cloud SQL instance | label `hobo-owner` | `settings.userLabels` in `instances.insert` | `instances.get` |
| Memorystore instance | label `hobo-owner` | `labels` in `instances.create` | `instances.get` |
| Cloud Run service and job | annotation `hobo.dev/owner` | `annotations` in `create` and every `patch` | `get` |
| Cloud Tasks queue | the recorded resource name | nothing: a queue has no labels or annotations | the request's `physicalId` |

The label holds `resourceOwnerMark(owner)`, because a label value is limited to
63 lowercase characters. The annotation holds the whole owner. Label updates are
never sent: the `PATCH` calls of the labelled products name only the fields they
change, so the mark and the customer's own labels stay. The Cloud Run mask
includes `annotations`, so its update sends back every annotation it read and
is fenced by the observed `etag`.

Limits:

- A Cloud Tasks queue whose create response was lost before its name was
  recorded is refused on the retry. Delete the queue, or record its resource
  name, to continue. A queue somebody deleted and created again under the same
  name cannot be told apart from the recorded one.
- A request without an owner writes no mark and is proven only by its recorded
  `physicalId`. A resource carrying another owner's mark is then judged by that
  recorded id alone.
- Resources created before the mark existed carry none and are refused when the
  request names an owner.
- Anyone who may edit labels or annotations in the project can forge or remove a
  mark. Bucket names are global and Cloud Storage returns only a project
  number, so the bucket's project is not compared with the configured one.
- The proof is read just before the change. Only Cloud Run updates are fenced
  against a replacement in between.

### Long-running Operations, handled honestly

Cloud SQL and Cloud Run answer a create with an `Operation` whose `done` is
`false`; the resource is not ready. This package never reads that as a finished
create. It polls the operation to a terminal state through the same injected
transport under a **bounded, injected** budget (`operationPoll: { attempts,
beforeAttempt }` — no clock, no unbounded loop), and when the budget runs out
without a terminal answer the outcome carries `operationConfirmed: false` plus a
diagnostic saying the resource is *not* confirmed ready. An operation that
finishes with an error becomes `RESOLVER_PROVIDER_REJECTED`. A `delete()` that
cannot be confirmed **raises** rather than returning quietly: on that path
silence is the success report and there is no diagnostics channel to qualify it.

### Credentials, transport, errors

`credentialRef` is a **locator**, never material — the same `scheme://…` grammar
core's `parseResolveRequest` enforces. A token-shaped value is refused with
`RESOLVER_CREDENTIAL_NOT_A_REF` and never echoed; the material comes from the
injected `resolveCredential(ref)` and reaches exactly one place, the
`authorization: Bearer …` header. It is never logged, never placed in `outputs`,
and Google's error text is redacted (`redactGcpText`) before it reaches any
message or diagnostic. Fields of a Google response are read as own properties
only, so an inherited member such as `constructor` never reads as a field.

Every call goes through core's `guardTransport` with a **per-service** policy
(`gcpTransportPolicy(service)`): HTTPS only, one exact host, one path prefix, no
redirect chasing, 20 s and 512 KiB caps, refuse rather than clamp.
`*.googleapis.com` is deliberately *not* allowlisted — a wildcard would readmit
every Google API at once — and a per-service policy means a Cloud SQL path
cannot be sent to the Cloud Storage host.

### HONEST SCOPE — resolvers

This supersedes the "catalog only" note above for the resolved products listed
here, and only for them.

- The resolvers are exercised against an **injected fake transport**. There is
  no live GCP call, no real credential, no network egress and no Google Cloud
  project anywhere in this package's tests. Passing tests prove the request
  shapes, the convergence property and the refusal behaviour — not that a deploy
  works.
- Endpoint paths, request bodies and response field names are written from
  Google's published REST documentation and have **not** been replayed against
  the running services. A field Google has since renamed would fail at deploy
  time, not here.
- Coverage is a slice of each product's API — enough to allocate, observe,
  converge and remove. IAM bindings, Cloud Run traffic splits, Cloud SQL users
  and databases, Pub/Sub subscriptions and Secret Manager *versions* are all out
  of scope; the secret resolver deliberately creates the container only and
  never writes material.
- Whether a matching Resource Definition is registered for these `gcp.*` product
  ids is still checked at resolution time (`YARD_BINDING_PRODUCT_UNKNOWN`), not
  here.

### Budgeted Cloud Run execution

Budgeted execution supplies a sha256 `desired.artifactDigest` and the request's
`owner`. `desired.ownershipRef` is accepted and ignored; ownership comes only
from `owner`.
The resolver writes native `hobo.dev/owner` / `hobo.dev/artifact` annotations and
publishes the observed native artifact annotation as `outputs.artifactMarker`.
`outputs.artifactDigest` is the independently read container image's immutable OCI
digest. An annotation does not verify content.
Foreign project/location/resource/operation IDs, missing ownership and another
artifact's target are refused. A new artifact uses a new immutable target name; source
retirement cannot delete a name now carrying another artifact.

`outputs.ready` requires matching positive observed/current generations, a successful
terminal condition, completed reconciliation, exactly one approved container with the
declared image, and actual CPU, memory, replica/concurrency bounds and ingress.
Budgeted services declare those bounds
explicitly. Quantity comparisons recognize equivalent CPU/memory representations.
A completed operation with a missing post-read remains unconfirmed. Capacity drift
cannot become ready merely because the artifact annotation matches. Updates use an
observed `etag`; retirement verifies an independent absent read after terminal deletion.

`test/hosting-lifecycle.test.ts` covers these observations and negative controls
against `contracts/provider-gcp-cloud-run-hosting.pact.json`, a hand-authored
pact written from the Cloud Run Admin API v2 reference (service get, create and
delete, the `Service` resource and its long-running `Operation`). Each observed
service state is a recorded service name, and the tests replay the pact through
`pactBackedTransport` with no unmatched request and no fidelity violation. No
provider has verified this pact. Payloads Cloud Run does not return (a foreign
resource or operation name, credentials in the URI, a non-`run.app` URI,
non-numeric generations) stay inline in that file.
Static list-price signals are tagged `estimate`; placeholder zero is `unknown`.
Current bounded quotes and authoritative account usage are supplied independently of
those hints. These modeled-API tests do not replace isolated live-project acceptance.

## Host forms for self-hosted data stores

`GCP_HOST_FORMS` (`src/host-forms.ts`) states, for compute products this
package already declares, whether each could host a self-managed, stateful,
TCP-served data store such as PostgreSQL: a long-running VM or container, a
persistent volume, inbound TCP, and enough control to run backups. Every facet
is cited to the vendor's documentation with the date it was read. It adds no
product and does not change the published Capability Manifest; it is read by
`assessSelfHostedDataStore` in `@hobo/core`. Cited documentation only — nothing
has been deployed onto these products from this repository. See
[`docs/design/postgres-backend-catalog.md`](https://github.com/Hobo-Labs/HoBo/blob/3e96e0a51e5f0d286cd9639898913ae0d304c8ba/docs/design/postgres-backend-catalog.md).

### Virtual machine and block storage (catalog only)

`computeEngineInstance()` (`gcp.compute-engine-instance/v1`, slot `service`, `service.worker/v1`) and `persistentDisk()`
(`gcp.persistent-disk/v1`, slot `bucket`, `bucket.filesystem/v1`) are in the default Yard so
the VM-plus-block-storage form can be declared and assessed. They are catalog
only: both ids are in `GCP_UNRESOLVED_PRODUCT_IDS`, no resolver ships, and
nothing here provisions either. `GCP_HOST_FORMS` cites the vendor's
documentation for the VM and for the attached volume.

## Ordering

Resolver lists and keys sort with `compareCodeUnits` from `@hobo/core/order`, so their order is the same on every host and locale.
