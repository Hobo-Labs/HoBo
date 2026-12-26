# @hobo/cloud-digitalocean

The DigitalOcean `CloudProvider`: the DigitalOcean row of the cross-cloud
equivalence table, a full allocatable Yard catalog, and bearer-token
`ResourceResolver`s for the convergent half of it.

```sh
pnpm --filter @hobo/cloud-digitalocean test
```

## What this package ships

- **Equivalence → default Resource Definitions** (`EQUIVALENCE_CLASSES` /
  `createDigitalOceanProvider`), with Matching's `satisfies` answering
  full/partial/none rather than fabricating parity.
- **`realize()` → `hobo.iac-program/v1`** for the primary Pulumi lane, with
  bind edges resolving as `${resources.<dep>.outputs.binding}` across a whole
  deployment plan.
- **A typed authoring surface**: `digitalocean.with.appPlatform(…)` and friends
  emit provider-specific option blocks that are inert for other providers, and
  the slot factories (`appPlatform.service()`, `managed.postgres()`, `spaces()`,
  …) each own one `(slot, profile, productId)` triple so a profile string is
  never typed by hand.
- **A default Yard catalog** (`digitaloceanYardSpec()`): what DigitalOcean *can*
  allocate, per slot, as canonical rows `@hobo/yards` parses.
- **Direct API resolvers** (`digitaloceanResolvers()`): read-or-create
  reconciliation against `api.digitalocean.com/v2` over an injected, guarded
  transport.
- **The published Capability Manifest**, with declared cost facts and a
  credential-locator auth posture that stores no material.

## Honest scope

- **No live deploy is proven here.** The resolvers are exercised against an
  *injected fake* transport modelling a DigitalOcean team. A real deploy
  additionally needs a real token, real network egress, and a real account,
  none of which a unit test supplies.
- **All 15 catalogued products have resolvers**
  (`DIGITALOCEAN_RESOLVED_PRODUCT_IDS`), including Spaces over SigV4 on its own
  guarded host with its own key pair, Block Storage volumes, DOKS clusters,
  Functions, and App Platform workers and jobs. A worker and a job really are *components
  inside* an app spec rather than standalone resources — but that shapes the
  resolver rather than preventing it: `PUT /v2/apps/{id}` replaces the whole
  spec, so a component converges by read-modify-write, which is idempotent. Three
  rules keep that safe, and all are tested: the component resolver never
  creates the app (that would race the resolver that owns it), it changes only
  an app that carries the requesting deployment's owner marker, and every part of the spec it does
  not own is carried through the write.
- **Functions has two layers, and only the outer one is on the v2 API.** An
  earlier revision of this README said there was no function resource at all.
  That was inspecting the wrong layer: `/v2/functions/namespaces` manages
  namespaces, and each namespace record carries an `api_host` serving an
  OpenWhisk-compatible API where a function *is* addressable —
  `GET|PUT|DELETE /api/v1/namespaces/{ns}/actions/{name}`, with
  `PUT ?overwrite=false` creating only when the name is free. The resolver
  sends `?overwrite=true` only for a function it has proven its own. The
  non-determinism the old note described belongs to `doctl serverless deploy`,
  which builds an archive from a source tree; that is a build step in the CLI,
  not the API. `DIGITALOCEAN_UNRESOLVED_PRODUCT_IDS` is now empty, and stays
  exported so that stops being true loudly rather than quietly.
- **The Functions namespace host is not a constant, and is still guarded
  exactly.** It is read from DigitalOcean's own control plane rather than from
  `desired` — a host in a property bag is a host an author could point anywhere,
  and the namespace credential would go with it — then checked against the
  `faas-<region>-<id>.doserverless.co` shape, and only then turned into a
  one-host policy. The conformance matrix probes a *different* namespace host as
  the foreign-host case, which is exactly what a shape check alone would wave
  through. The two credentials never cross: the personal access token addresses
  the control plane, the namespace's Basic credential addresses the namespace
  host, and neither appears in an output or a diagnostic.
- **This resolver deploys a function that is already built.** Producing the code
  or the archive stays outside it, the same way the App Platform resolvers
  forward a spec rather than assembling one — which is also what keeps the same
  request producing the same function twice.
- **Only the Droplet declares a Resource Definition**
  (`DIGITALOCEAN_DROPLET_DEFINITION`). Its conformance is `unknown`, because no
  live run exists, so selection refuses it. A host that holds proof builds it
  with `createDigitalOceanDropletDefinition`. Every other `digitalocean.*`
  product id still fails closed at resolution (`YARD_BINDING_PRODUCT_UNKNOWN`).
- **Endpoint paths and field names are transcribed** from DigitalOcean's
  published API reference, not replayed against the running service. A field
  DigitalOcean has since renamed would fail at deploy time, not here.
- **Cost facts are `declared-provider`**, transcribed from the public pricing
  page rather than attested by a signed billing feed.
- **Two slots are deliberately empty.** DigitalOcean sells no first-party queue
  and no first-party secret store, so `queue`, `topic` and `secretRef` carry no
  rows. An empty slot is a gap an author can see; a row pointing at a product
  that does not exist is a portability lie.

## Which resources HoBo may change

A matching name does not make a resource HoBo's. Every resolver writes the owner
that asked in the create call, where DigitalOcean has a place for it, and reads it
back before it updates or deletes anything. A resource without that proof is refused
with `RESOLVER_OWNERSHIP_UNPROVEN` and left as it was. To hand a resource to a
deployment, set the marker to the value the refusal names.

| Product | Proof |
| --- | --- |
| VPC networks | `hobo-owner:<owner>` at the start of the description |
| Managed databases, Droplets, Block Storage volumes, DOKS clusters | `hobo-owner:<owner>` tag |
| App Platform services and static sites | `HOBO_OWNERSHIP_REF` in the app's `spec.envs` |
| App Platform workers and jobs | `HOBO_OWNERSHIP_REF` in the component's own `envs` |
| Functions | `hobo-owner` annotation |
| Load Balancers, Cloud Firewalls | The id this deployment recorded, or the exact generated name `hobo-<owner mark>` |
| Spaces | The recorded `<region>/<bucket>` id, or the exact generated name `hobo-<owner mark>` |

A Load Balancer's `tag` and a Cloud Firewall's `tags` select the Droplets they
apply to, and Spaces documents no bucket tags, so none of the three can carry a
marker. If the answer to their create is lost before the id is recorded, a retry
with an authored name finds the resource and refuses it; check it, then remove it
or import its name. Writing tags needs the `tag:create` scope on the token.

The id of a Spaces bucket is `<region>/<bucket>`, for example `nyc3/assets`, and the
id of a function is `<namespace>/<function>`. When a request pins such an id and
`desired.region`, `desired.namespaceId` or the name now leads elsewhere, the resolver
refuses it with `RESOLVER_PRODUCT_UNSUPPORTED` before it reads or changes the bucket or
function. HoBo does not move either. Set the value back, or delete the recorded
resource first.

HoBo cannot detect every bucket somebody else made in your account. A reconcile
checks `HEAD /{bucket}` and sends `PUT /{bucket}` only on a `404`. A bucket that your
account gains between the two calls could be recorded as HoBo's if Spaces answers the
`PUT` with success. DigitalOcean's
[create-bucket reference](https://docs.digitalocean.com/reference/api/spaces/) shows
only `200 OK` and does not say what a `PUT` for a bucket you already own returns
(read 2026-12-26). HoBo has not tested it against Spaces. A `409` is refused.

Workers and jobs share the app's spec, so the owners are compared:

- A worker or job is added, changed or removed only in an app whose own marker names
  the same deployment. An unmarked app or another deployment's app is refused.
- An app is not deleted while it holds a worker or job marked by another deployment.
  Remove that component with the deployment that added it, or take it out of the app
  spec yourself, then delete the app again. Unmarked components go with the app.
- An app update keeps the marked workers and jobs that `desired.spec` does not name.
  If `desired.spec` names one of them, the update is refused when another deployment
  marked it. When this deployment marked it, the authored body replaces it and the
  marker stays, so the worker or job resolver can still change and remove it. Define a
  component in one place only, or the two resolvers overwrite each other on every run.
- `desired.spec` cannot set `HOBO_OWNERSHIP_REF` on a worker or job itself.

`read` refuses an unproven resource when the request names an owner. Without an
owner it only observes.

## Convergence, and what it costs

Persisted `ref.physicalId` pins every observation and deletion to the exact provider
resource. A renamed resource cannot be replaced by a new resource under its former name;
a missing pinned resource requires a separately authorized replacement. Name discovery
must finish its bounded listing before asserting either absence or uniqueness.

Resolver outputs expose `ready` and `operationConfirmed`. Missing, provisioning and
drifting state remain unconfirmed. A mutation acknowledgement does not confirm the
operation; the durable host observes again, and retirement requires a fresh absent read.
App Platform keeps readiness false while another deployment is in progress.

Hosting `artifactDigest` is a canonical SHA-256 reference. Droplet creation writes it
as a native tag; App Platform writes a general runtime environment marker and reads
it only from the active deployment's spec. Outputs never copy the requested marker
into evidence. Native tags identify a resource; an independent
application probe must still prove the served artifact and health. Explicit `userData`
can supply non-sensitive bootstrap code for a Droplet; it must not contain credentials.

Published rates carry `pricingStatus: "estimate"`; a static free-tier declaration is
not a tenant balance or a verified zero bill. Production admission uses fresh, bounded
quotes and the shared authority. `test/hosting-lifecycle.test.ts` and the actual
`#CostFact` CUE corpus exercise identity, asynchronous state, markers and price evidence.

DigitalOcean's v2 collections are keyed by a server-assigned id, not by the
name the caller chose, so "does my resource already exist" is a *listing*
question. Every `reconcile()` pages the collection — under a bounded page
budget — before it creates anything. That has three consequences worth stating
plainly:

1. **Two records with the same name is a refusal, not a coin flip.**
   DigitalOcean does not enforce name uniqueness on Droplets or Load Balancers,
   and picking "the first one" would make the managed resource depend on the
   order the API answered in.
2. **An exhausted page budget is a refusal too.** Concluding "absent" from a
   budget that ran out would create a duplicate of a resource on the page
   nobody read. Raise `maxListPages` if the team really is that large.
3. **Provisioning is asynchronous and nothing here polls.** A create comes back
   `status: "creating"` and that lands in `diagnostics` as *accepted, not
   confirmed*. A resolver that blocked a deploy on a provider's provisioning
   clock would be worse than one that reports the truth.

`"replace"` is never emitted. Replacing a database or a Droplet destroys data,
so drift on an immutable field (region, engine, image) is reported as a
diagnostic and left for a human.

## Parse, don't validate

Every untrusted value crosses a parse boundary that returns a derived parsed
type or a typed refusal: `parsePublishedManifest` for the published well-known
documents, `parseJsonRecord` for an API response body, `resolveToken` for a
`credentialRef`, and `slotBinding()` in `@hobo/core` for every catalog row.
Downstream code never re-checks a DTO. Fields of a parsed response record
and app spec components are read as own properties only, so a key such as
`constructor` is never answered by an inherited member.

## Event architecture

The provider holds no state. Its manifest snapshot enters the event store as a
registry fact; Matching folds the registry materialized view and records
`match.Decided`; the single-writer ResourceActor dispatches realization; and
`normalizeDigitalOceanYardSignal` folds native App Platform and VPC signals into
`yard.*` events. Read stores rebuild from the log, so no snapshot here is
load-bearing.

## API surface reached

| Product | Endpoint |
|---|---|
| `digitalocean.app-platform-service/v1`, `…-static-site/v1` | `GET/POST/PUT/DELETE /v2/apps` |
| `digitalocean.managed-{postgres,mysql,mongodb,opensearch,valkey}/v1` | `GET/POST/DELETE /v2/databases`, `PUT /v2/databases/{id}/resize` |
| `digitalocean.droplet/v1` | `GET/POST/DELETE /v2/droplets` |
| `digitalocean.vpc/v1` | `GET/POST/DELETE /v2/vpcs` |
| `digitalocean.firewall/v1` | `GET/POST/DELETE /v2/firewalls`, `GET/POST /v2/tags` |
| `readDropletSizes`, `readDigitalOceanAccount`, `readTaggedDroplets` | `GET /v2/sizes`, `GET /v2/account`, `GET /v2/droplets` |
| `digitalocean.load-balancer/v1` | `GET/POST/PUT/DELETE /v2/load_balancers` |
| `digitalocean.block-storage/v1` | `GET/POST/DELETE /v2/volumes`, `POST …/actions` |
| `digitalocean.kubernetes-cluster/v1` | `GET/POST/DELETE /v2/kubernetes/clusters` |
| `digitalocean.spaces/v1` | `HEAD/PUT/DELETE /{bucket}` on `<region>.digitaloceanspaces.com` (SigV4) |

| `digitalocean.app-platform-worker/v1` | `GET /v2/apps` + `PUT /v2/apps/{id}` (read-modify-write on `spec.workers`) |
| `digitalocean.app-platform-job/v1` | `GET /v2/apps` + `PUT /v2/apps/{id}` (read-modify-write on `spec.jobs`) |

| `digitalocean.functions/v1` | `GET /v2/functions/namespaces/{id}` for the host and credential, then `GET|PUT|DELETE /api/v1/namespaces/{ns}/actions/{name}` on `faas-*.doserverless.co` |

`DIGITALOCEAN_UNRESOLVED_PRODUCT_IDS` is empty.

## A server's network, firewall and price

`DIGITALOCEAN_NETWORK_PRODUCT_IDS` names two resolvers that no Yard slot offers:

- `digitalocean.vpc/v1` takes `region` and an optional `ipRange`. DigitalOcean
  makes the first network in a region that region's default and refuses to delete
  a default network, so the outputs carry `regionDefault`.
- `digitalocean.firewall/v1` takes a `targetTag`, a list of `outbound` rules and
  an optional list of `inbound` rules. With no `inbound` rule, nothing may
  connect in. It attaches by tag, so create it before the server that carries the
  tag. Rules that differ from the request are reported, never rewritten.

`readDropletSizes` returns each size's capacity, regions and price from
DigitalOcean's own answer, in millionths of a dollar rounded up. A size
without a usable price, capacity or region list is left out, so it cannot be
quoted. `readDigitalOceanAccount` returns the account
and team ids, the account status and the Droplet limit. `readTaggedDroplets`
lists every Droplet that carries a tag, so a caller can find two servers that
share a name.

## Host forms for self-hosted data stores

`DIGITALOCEAN_HOST_FORMS` (`src/host-forms.ts`) states, for compute products this
package already declares, whether each could host a self-managed, stateful,
TCP-served data store such as PostgreSQL: a long-running VM or container, a
persistent volume, inbound TCP, and enough control to run backups. Every facet
is cited to the vendor's documentation with the date it was read. It adds no
product and does not change the published Capability Manifest; it is read by
`assessSelfHostedDataStore` in `@hobo/core`. Cited documentation only — nothing
has been deployed onto these products from this repository. See
[`docs/design/postgres-backend-catalog.md`](https://github.com/Hobo-Labs/HoBo/blob/3e96e0a51e5f0d286cd9639898913ae0d304c8ba/docs/design/postgres-backend-catalog.md).

## Tests

`pnpm --filter @hobo/cloud-digitalocean test` runs against the built `dist/`. Under turbo the `build`
dependency already produced it; a standalone run builds it once through `scripts/dev/ensure-built.mts`.
The `pretest` hook does not rebuild `dist/` itself, so a CI shard running several workspace tests at
once never reads half-written declarations.

The declaration, default-Yard, shared redaction and Yard event fold tests run the
shared suites from `@hobo/testing-conformance/cloud`, a workspace development
dependency, so turbo builds that package before these tests and impact
selection sees the edge.

## Contracts

- `contracts/provider-digitalocean-boundary.pact.json` — the HoBo-internal
  resolver boundary (manifest publish, realize, resolve).
- `contracts/provider-digitalocean-api.pact.json` — hand-authored consumer
  expectations for the DigitalOcean API v2 calls the resolvers make on
  `/v2/databases`, `/v2/droplets`, `/v2/load_balancers`, `/v2/apps`,
  `/v2/volumes`, `/v2/kubernetes/clusters`, `/v2/vpcs`, `/v2/firewalls`,
  `/v2/tags`, `/v2/sizes` and `/v2/account`, written from the
  [DigitalOcean API reference](https://docs.digitalocean.com/reference/api/digitalocean/)
  and its [OpenAPI specification](https://github.com/digitalocean/openapi).
- `contracts/provider-digitalocean-functions.pact.json` — hand-authored
  expectations for the Functions namespace lookup
  (`GET /v2/functions/namespaces/{id}`) and the namespace host's
  [OpenWhisk actions API](https://github.com/apache/openwhisk/blob/master/docs/rest_api.md).
- `contracts/provider-digitalocean-spaces.pact.json` — hand-authored
  expectations for the Spaces bucket calls (`HEAD`, `PUT`, `DELETE /{bucket}`),
  written from the [Spaces S3 compatibility reference](https://docs.digitalocean.com/reference/api/spaces/).

No provider has verified these pacts. Each interaction description starts with
the account state it belongs to (`databases absent: …`), and
`test/support/pact-world.ts` builds a `pactBackedTransport` world from one
state's interactions, with a `PactLifecycle` where a read answers differently
after a write. `hosting-lifecycle.test.ts`, `resolvers.test.ts` and
`resolvers-volumes-clusters.test.ts` drive the resolvers through those worlds
and assert after every test that no call went unmatched and none broke the
recorded headers or bodies. Inline doubles remain only for answers the
documented API cannot give: a page holding `null`, an exact-ID read naming
another droplet, a droplet status outside the documented set, and a namespace
record whose `api_host` is not a Functions host.

`resolvers-edges.test.ts` drives the shared wrapper the same way. The API pact
records DigitalOcean's documented `401`, `429` and `500` error bodies with
their rate-limit headers, a second droplet page that holds a duplicate name, and
a `404` on every product's delete. In that file an inline change rewrites
only the body or status of a recorded answer after the request has matched,
for faults DigitalOcean does not document: a page without its list array, a
record without a usable id, a non-JSON or empty error body from a proxy, and a
record carrying only an id and a name.

## Ordering

Resolver lists and keys sort with `compareCodeUnits` from `@hobo/core/order`, so their order is the same on every host and locale.
