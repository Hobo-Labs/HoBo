# @hobo/iac-alchemy-rivet

The SDK release stages this extension as `@hobo-labs/iac-alchemy-rivet` and its
runtime as `@hobo-labs/runtime-rivet`. Examples below use workspace imports;
external consumers use the corresponding public names after a release is published.

This package composes the Alchemy IaC adapter with the Rivet runtime. It
contains no independent actor implementation or persistent service.

The mapper follows parse, don't validate: `bindRivetDurableTopicSource`
captures a source fence and returns the checked `RivetStandaloneSource` as a
parsed domain type after authenticating the runtime's locally branded actor,
the registry, pool authority and host verifier. The TypeScript type is not a
nominal security proof; the resource constructor rechecks the source before
the provider effect and during deployment. The source-claim protobuf and CUE
model document the portable values passed to the host verifier; the live
function and actor identities are verified separately and are not serialized.

The declaration is a command to construct a single Alchemy resource. Topic
commands and events belong to the Rivet actor's retained log; this composition
owns no event store, materialized view, projection, snapshot, or read store.
The actor's durable storage and its recovery guarantees remain the host's
responsibility, as described in the runtime guide below.


`@hobo/iac-alchemy-rivet` maps the opt-in
`@hobo/runtime-rivet` retained topic-log actor to an Alchemy
`Rivet.DurableObject`. Its explicit
`RIVET_DURABLE_TOPIC_LOG_CAPABILITIES` profile supports topic creation,
publication, retained-log reads, audit and compaction. Consumer groups, leases,
acknowledgements and dead letters are unsupported. This partial asynchronous
profile does not implement the full HoBo Bindle topic or message bus contract;
their capability reporting remains unsupported for the retained-log actor.

`createRivetBindleMessagingApplication` in `@hobo/iac-alchemy-rivet/bindle-messaging`
composes the topic host with named remote queue transports for one HTTP handler.
The caller supplies and verifies each queue actor and transport, including limits;
queue operations remain subject to their declared grants. Revocation prevents
future queue operations, and an unknown result must be reconciled by operation ID.
`createRivetBindleMessagingMappers` from `@hobo/iac-alchemy-rivet/bindle-messaging-mapper`
maps the application and its captured topic and queue dependencies to one
Alchemy `Rivet.DurableObject` pool. It checks the complete graph, actor registry
and host-verified source and pool; the reporting lists the union of operations
available across the captured resources, with each resource's grants enforced
separately. The supplied transport must address the attested queue actor.
The bounded `BindleMessagingMapping` model covers one application, one topic,
one queue, grant matching, registry and graph checks, and single-resource
accounting. It assumes that the host's attestations are truthful; it does not
prove the mapper implementation or the provider's behavior. The bounded
`RivetMessagingBudget` model checks that this single physical resource is
accounted for before admission, a bounded budget requires a complete supplied
model, and unpriced admission requires an absent model and explicit policy. It
abstracts the mapper, financial authority and host attestations; it does not
prove their implementations.
The local Rivet engine integration test previews the Alchemy-selected pool,
starts the selected application source, and exercises topic publication and
queue enqueue from both web and UI handlers. It checks repeated calls and rejects
another tenant; the Alchemy provider itself is simulated in that test.

## HTTP application with key-value storage

One application can bind one named asynchronous key-value dependency to a
Rivet actor in the same Alchemy `Rivet.DurableObject` pool:

```ts
import { bindle, sessionReplay } from "@hobo/bindles";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import { createRivetAsyncKvActor } from "@hobo/iac-alchemy/rivet/kv";
import { bindRivetBindleKvEntrypoint, createRivetBindleKvApplication } from "@hobo/iac-alchemy-rivet/bindle-kv";
import { createRivetBindleKvMappers } from "@hobo/iac-alchemy-rivet/bindle-kv-mapper";
import { setup } from "rivetkit";

const shop = bindle("shop", (b) => {
  const settings = b.kv().allow("get", "set");
  return { settings, web: b.web().with(sessionReplay({ enabled: false })).dependsOn(settings) };
});
const storage = createRivetAsyncKvActor(host.kvActorOptions);
const app = createRivetBindleKvApplication({
  actorName: "web",
  storage,
  transport: host.kvTransport,
  verifyScope: (claim) => host.verifyKvScope(claim),
  authorize: (claim) => host.authorizeHttp(claim),
  graph: { bindleName: shop.name, applicationName: "web", resources: shop.resources, edges: shop.edges },
  resourceName: "settings",
  maxInFlight: 8,
  timeoutMs: 5000,
  verifyKv: (claim) => host.authorizeKv(claim),
  application: (kv) => async () => {
    const result = await kv.get("greeting");
    return result.status === "ok"
      ? Response.json({ greeting: result.value && new TextDecoder().decode(result.value) })
      : Response.json(result, { status: 503 });
  },
});
const registry = setup({ use: { web: app.application.http.actor, [storage.actorName]: storage.actor } });
const mappers = createRivetBindleKvMappers({
  application: app,
  source: { ...host.httpSource, registry, binding: app.application.http },
  poolDigest: host.poolDigest,
  isolationDigest: host.isolationDigest,
  poolHost: host.poolHost,
  verifyPool: (claim) => host.verifyExclusivePool(claim),
});
const program = mapBindleToAlchemy(bindRivetBindleKvEntrypoint(shop, app), mappers, {
  assessRequirements: (requirements) => host.assessRequirements(requirements),
});
```

The application factory also receives the scoped `hobo:keyvalue/store@0.1.0`
async WIT host as its second argument. The shared messaging composition exposes
the same interface as `kv.wit("settings")`. A component runtime must connect
that host through an async-capable execution path.

The supplied `host` owns source, transport, storage, pool and authorization
attestations. The scoped store enforces the declared operations and reports
unknown mutations; reconcile those before retrying. The host must bound actor
instances and total storage. This mapping exposes the asynchronous JavaScript
store and does not implement the synchronous WASI key-value interface. The
capability report marks this limitation and any undeclared operations. The
single physical pool still needs a complete supplied price model for bounded
budget routing, or an explicit unpriced policy. The live test uses a real
local Rivet engine and runs a compiled component through the scoped async WIT
host against the actor; its source and pool attestations are test stubs.
The finite `RivetKvBinding` model checks one pool, grant, operation and
revocation under host-attestation assumptions; it does not prove the code,
Rivet, or the supplied authorities.

## HTTP application with a bounded bucket

The standalone bucket mapper binds one named `b.bucket()` dependency to the
same Alchemy `Rivet.DurableObject` pool as an HTTP application. Create a
`createRivetBindleBucketApplication` using the same actor, transport, graph,
scope and pool authorities as the key-value example, with `resourceName` set
to the bucket name and `verifyBucket` authorizing the exact object operation,
storage key and isolated namespace. Its application factory receives a store
with asynchronous `read`, `write` and `delete` methods. A write supplies the
object name, content type, byte body, byte size and SHA-256 digest. Use
`bindRivetBindleBucketEntrypoint` and `createRivetBindleBucketMappers` to map
the Bindle; these exports are available from the `bindle-bucket` and
`bindle-bucket-mapper` package subpaths.
The factory's second argument is the scoped asynchronous
`hobo:blobstore/store@0.1.0` host; a composed application obtains it with
`buckets.wit("assets")`. `instantiateBindleBucketAsync` can connect one such
host after the caller verifies the component digest, import list and factory.
It requires asynchronous suspension and fences the scope after unresolved
startup. A component with additional imports requires verified composition.
The composed storage test builds the runtime WIT bindings and runs a compiled
component against key-value and bucket actors in a local Rivet engine.

This mapping limits a body to 20,480 bytes and requires the host to attest
exclusive access to the bucket's byte-store namespace and tenant isolation.
Rivet's actor storage bounds and the shared pool must be included in any
supplied pricing model. Unknown writes and deletes require reconciliation.
The mapper reports that blob events, presigned URLs, streaming and synchronous
WASI blobstore access are unsupported. The live test uses a local Rivet engine;
its source, pool and transport attestations are test stubs.
`createRivetBucketRecordBinding` captures the same grant, actor and transport
for a host that composes multiple application dependencies. Its scope and
object authorities are rechecked during use; an unverified or revoked binding
cannot be used as a verified record.

Define the actor and its registry in a module that is safe for the IaC planner
to import:

```ts
// events.ts
import { setup } from "rivetkit";
import { createRivetDurableTopicActor } from "@hobo/runtime-rivet";
import { host } from "./host.js";

export const events = createRivetDurableTopicActor({
  actorName: "events",
  semanticDigest: host.topicSourceFence.environmentDigest,
  now: () => host.trustedClock.nowMs(),
  resolveScope: (input) => host.resolveTopicScope(input),
  authorize: (claim) => host.authorizeTopicOperation(claim),
  verifyIngress: (claim) => host.verifyBoundedTopicIngress(claim),
});
export const registry = setup({ use: { events: events.actor } });
```

Alchemy runs the separate, source-fenced pool entrypoint:

```ts
// events-main.ts
import { registry } from "./events.js";
registry.start();
```

The IaC declaration imports the inert definition and specifies the absolute
path to that exact entrypoint:

```ts
import { rivetDurableTopicResource } from "@hobo/iac-alchemy-rivet";
import { events, registry } from "./events.js";

const topicLog = rivetDurableTopicResource({
  main: absoluteEventsMainPath,
  resourceName: "events",
  bindleName: "events-app",
  sourceDigest,
  sourceFence: host.topicSourceFence,
  poolDigest,
  isolationDigest,
  poolHost,
  registry,
  binding: events,
  verifySource: (claim) => host.verifyTopicSourceAndExclusivePool(claim),
});
```

The actor's captured `semanticDigest` must equal the source fence's
`environmentDigest`, which appears in the authorized Alchemy plan. Equality
is only an identity check: the trusted host must independently attest that the
digest covers the complete executable and dependency closure, actor identity,
fixed profile, behavior-affecting configuration and build/upload environment.
The actor brand is local to one `@hobo/runtime-rivet` module instance. In the
IaC process, construct the actor using the same installed runtime instance that
the mapper resolves as its dependency; duplicate runtime copies fail closed as an
unrecognized binding. The separately bundled pool process constructs its own
actor, whose exact source and configuration the host must attest independently.
It must also verify that the main starts this exact registry and authorized
policies on the attested exclusive pool. The plan's complete
`composite.sourceRequirements` must include
`{ resourceId: "events", resourceType: "Rivet.DurableObject", bindleName:
"events-app", applicationName: "events", sourceKind: "rivet-async-topic",
sourcePath: absoluteEventsMainPath }`.

The host must authenticate tenant and instance scope, enforce ingress and
response limits, fence previous owners, and independently provide durable
storage and a monotonic clock. Deleting or recreating the actor can destroy
its retained log and idempotency records; state transfer, draining and verified
destruction authorization are host obligations. See the
[runtime actor guide](../../runtime/rivet/DURABLE-TOPIC-ACTOR.md)
for exact bounds and failure outcomes. The target is unpriced unless the host
supplies an authorized pricing model; unpriced execution requires its own
explicit policy decision.

## Durable topic bus

Use `createRivetDurableTopicBusActor` with an independently verified `authorizeInstanceScope` callback, then pass its branded binding to `rivetDurableTopicBusResource`. The bus profile supports subscriptions, consumer groups, delivery leases, acknowledgement, dead letters, compaction, and audit within its advertised limits. Its host must fence the complete instance, including all dead-letter destinations, and authenticate the same source and pool evidence as the retained log.

## HTTP application with a topic bus

`@hobo/iac-alchemy-rivet/http-topic-bus` composes one HTTP actor with a separately authorized durable bus actor in the same verified Rivet registry. The application factory receives the bound bus client:

```ts
import { setup } from "rivetkit";
import {
  createRivetHttpTopicBusApplication,
  createRivetHttpTopicBusMappers,
} from "@hobo/iac-alchemy-rivet/http-topic-bus";

// bus is a branded createRivetDurableTopicBusActor result.
// host supplies authenticated clientOptions and verifies the exact binding.
const app = createRivetHttpTopicBusApplication({
  actorName: "web",
  bus,
  clientOptions: host.busClientOptions,
  verifyScope: (claim) => host.verifyBusScope(claim),
  authorize: (claim) => host.authorizeHttp(claim),
  application: (messages) => async (request) => {
    const result = await messages.publish(host.messageFor(request));
    return Response.json({ status: result.status });
  },
});
const registry = setup({ use: { web: app.http.actor, events: bus.actor } });
const mappers = createRivetHttpTopicBusMappers({
  application: app,
  source: { ...host.httpSource, registry, binding: app.http },
  poolDigest: host.poolDigest,
  isolationDigest: host.isolationDigest,
  poolHost: host.poolHost,
  verifyPool: (claim) => host.verifyExclusivePool(claim),
});
```

The host must fence the complete source, registry, transport and pool through each request and response. An unknown publish result can have committed and must be reconciled. The raw bus composition above does not map a Bindle topic dependency. The finite model in `model/RivetHttpTopicBus.tla` checks a bounded authority and timeout abstraction; it does not prove the implementation or host.

For a Bindle that declares named topics, use the scoped composition instead:

```ts
import { bindle, sessionReplay } from "@hobo/bindles";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import {
  bindRivetBindleTopicEntrypoint,
  createRivetBindleTopicBusApplication,
  createRivetBindleTopicBusMappers,
} from "@hobo/iac-alchemy-rivet/http-topic-bus";
import { setup } from "rivetkit";

const shop = bindle("shop", (b) => {
  const orders = b.topic().allow("publish");
  return {
    orders,
    web: b.web().with(sessionReplay({ enabled: false })).dependsOn(orders),
  };
});

// The host supplies the branded bus, credentials, authorities and durable IDs.
const app = createRivetBindleTopicBusApplication({
  actorName: "web",
  bus,
  clientOptions: host.busClientOptions,
  verifyScope: (claim) => host.verifyBusScope(claim),
  authorize: (claim) => host.authorizeHttp(claim),
  bindle: {
    bindleName: shop.name,
    applicationName: "web",
    resources: shop.resources,
    edges: shop.edges,
    bindings: [{ resourceName: "orders", topic: "orders", subscriptions: [] }],
  },
  operations: host.persistedTopicOperations,
  hostOptions: (client) => host.topicHostOptions(client),
  application: (topics) => async (request) => {
    const outcome = await topics.topic("orders").publish(host.messageFor(request));
    return Response.json({ status: outcome.tag });
  },
});
const registry = setup({ use: { web: app.http.actor, [bus.actorName]: bus.actor } });
const mappers = createRivetBindleTopicBusMappers({
  application: app,
  source: { ...host.httpSource, registry, binding: app.http },
  poolDigest: host.poolDigest,
  isolationDigest: host.isolationDigest,
  poolHost: host.poolHost,
  verifyPool: (claim) => host.verifyExclusivePool(claim),
});
const program = mapBindleToAlchemy(
  bindRivetBindleTopicEntrypoint(shop, app),
  mappers,
  { assessRequirements: (requirements) => host.assessRequirements(requirements) },
);
```

The host must persist each provisioning operation ID across process restarts and reuse it when an outcome is unknown. The current mapping supports one captured HTTP application and its named topics; other application dependencies and topic dependents are rejected. It provisions journals before starting the handler and reports an unavailable response if provisioning is not confirmed.
Provisioning and scope failures return HTTP 503 even if application code changes
built-in array prototypes. The topic binding tests exercise those failure responses.
The mapper validates the complete graph and counts the shared
`Rivet.DurableObject` once in the financial inventory. The host must attest the
exact binding, source and exclusive pool before application startup.

The adapter derives its provisioning graph and mapper grant claims from the same
captured topic bindings, so later changes to caller-owned graph data cannot
change one independently of the other. The shared runtime uses its captured
array mapping intrinsic while compiling the graph.

The bounded `BindleTopicMapping` model checks a web or UI app and one UI
operation alongside the captured topic graph. It assumes authoritative verifier
claims, sequential provisioning and stable retry identities. It does not prove
the TypeScript implementation or the external provider.

The local Rivet engine test builds the selected pool source with Alchemy,
starts the mapped application and durable topic actor, and exercises retries and
tenant isolation. Its Alchemy provider is simulated; it does not verify hosted
Rivet deployment, networking or billing.

The topic actor source fence includes the shared runtime topic journal.

The local Rivet engine test uses a fixed test-only token instead of reading
user credentials.

The Rivet HTTP application binding also accepts UI kits as HTTP entrypoints; UI
`render` and `drive` operations remain unsupported.

## Asynchronous WIT queue resource

`rivetDurableQueueResource` maps a branded `createRivetDurableQueueActor`
binding to an Alchemy `Rivet.DurableObject`. The standalone registry must
contain exactly the named queue actor. The source fence's environment digest
must equal the binding's derived `semanticDigest`, which covers the supplied
implementation digest, queue key, allowed operations, limits and actor capacity
settings. Its allowed operations must match the Bindle queue declaration.

```ts
import { setup } from "rivetkit";
import {
  createRivetDurableQueueActor,
  rivetDurableQueueResource,
} from "@hobo/iac-alchemy-rivet";
import { host } from "./host.js";

const jobs = createRivetDurableQueueActor({
  actorName: "jobs",
  queueKey: "jobs",
  allow: ["enqueue", "dequeue"],
  semanticDigest: host.queueImplementationDigest,
  limits: host.queueLimits,
  now: () => host.clock.nowMs(),
  maxInFlight: 32,
  timeoutMs: 10_000,
  authorize: (claim) => host.authorizeQueueActor(claim),
});
const registry = setup({ use: { jobs: jobs.actor } });
const resource = rivetDurableQueueResource({
  ...host.queueSource({ registry, binding: jobs }),
  binding: jobs,
  registry,
});
```

The host supplies the immutable source fence, exclusive pool, trusted ingress,
physical ownership and epoch fencing, persistent storage, and storage quotas.
The fence's `environmentDigest` must be `jobs.semanticDigest`. To map a Bindle
queue declaration, pass `createRivetDurableQueueMapper(source)` as the `queue`
mapper to `mapBindleToAlchemy`. The mapper provisions the standalone queue; a
consuming application still needs a compatible dependency binding. The resource
does not attach a financial model. Supply one through the Alchemy target's
financial configuration when budget-aware routing is required.

`createRivetHttpWitQueueApplication` binds a Rivet HTTP actor's handler to a
scoped asynchronous queue host. The transport verifier must attest the exact
queue actor and tenant scope. The queue host checks the actor's permissions,
remote limits, and host authorization before dispatch and disclosure.

```ts
import { createRivetHttpWitQueueApplication } from "@hobo/iac-alchemy-rivet";

const application = createRivetHttpWitQueueApplication({
  actorName: "web",
  queue: jobs,
  transport: client.jobs.getOrCreate(["tenant-a", "jobs"]),
  verifyScope: (claim) => host.verifyQueueTransport(claim),
  authorizeHttp: (claim) => host.authorizeHttp(claim),
  authorizeQueue: (claim) => host.authorizeQueueCall(claim),
  now: Date.now,
  maxInFlight: 32,
  timeoutMs: 10_000,
  application: (queue) => async (request) => {
    const operation = host.queueOperationFromRequest(request);
    const outcome = await queue.enqueue({
      operation,
      message: { idempotencyKey: "job-1", body: new Uint8Array([1]), attributes: [] },
    });
    if (outcome.tag === "unknown" || outcome.tag === "expired") {
      return Response.json({
        tag: outcome.tag,
        operation: { id: outcome.val.id, expiresAtMs: outcome.val.expiresAtMs.toString() },
      }, { status: outcome.tag === "unknown" ? 503 : 409 });
    }
    return Response.json(outcome);
  },
});
```

The request operation must be stable across retries. Retry an `unknown` outcome
with the same operation; an `expired` operation requires reconciliation.

Map the application and its queue together with
`createRivetHttpWitQueueMappers`. Both declarations share the one verified
Rivet pool and the queue's declared permissions must match the actor binding:

```ts
import { bindle, sessionReplay } from "@hobo/bindles";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import { createRivetHttpWitQueueMappers } from "@hobo/iac-alchemy-rivet";

const definition = bindle("queue-app", (b) => {
  const jobsResource = b.queue().allow("enqueue", "dequeue");
  return {
    jobs: jobsResource,
    web: b.web(application.http.entrypoint)
      .with(sessionReplay({ enabled: false }))
      .dependsOn(jobsResource),
  };
});
const applicationRegistry = setup({
  use: { jobs: jobs.actor, web: application.http.actor },
});
const mappers = createRivetHttpWitQueueMappers({
  bindleName: "queue-app",
  application,
  ...host.applicationPoolSource({ application, registry: applicationRegistry }),
  verifyPool: (claim) => host.verifyPool(claim),
});
const deployment = mapBindleToAlchemy(definition, mappers, {
  assessRequirements: (requirements) => host.assessRequirements(requirements),
});
```

This composition maps one queue and one HTTP application to a shared
`Rivet.DurableObject`. The target's supplied pricing model must cover that
resource's storage and requests for budget-aware deployment routing. Individual
queue calls do not perform budget admission.

## Rivet document actor

`createRivetDocumentMapper` maps an explicitly supplied document actor to an
Alchemy `Rivet.DurableObject`. Its capability report supports reads and atomic
writes; query, administration and application dependency bindings remain
unsupported. The host retains dataset initialization and supplies an attested,
exclusive pool, source fence, storage quota and per-operation authority.

```ts
import { bindle } from "@hobo/bindles";
import { createRivetDocumentActor } from "@hobo/runtime-rivet";
import { createRivetDocumentMapper } from "@hobo/iac-alchemy-rivet/document-mapper";
import { setup } from "rivetkit";

const orders = createRivetDocumentActor({
  actorName: "orders",
  semanticDigest: host.documentImplementationDigest,
  maxInFlight: 16,
  timeoutMs: 10_000,
  authorize: (claim) => host.authorizeDocumentActor(claim),
});
const registry = setup({ use: { orders: orders.actor } });
const source = host.documentSource({ binding: orders, registry });
const app = bindle("shop", (b) => ({ orders: b.data().allow("read", "write") }));
const mappers = { data: createRivetDocumentMapper(source) };
```

Pass `app` and `mappers` to `mapBindleToAlchemy`. The source fence's
`environmentDigest` must equal `orders.semanticDigest`; the host independently
attests the actor, registry and executable closure. The resulting inventory
contains the actor once. Supply a pricing model covering that resource to use
budget ranking and admission, or explicitly authorize unpriced routing. A
partial model cannot take the unpriced path. Runtime calls are not independently
budget-routed. Construct `createRivetDocumentClient` around the verified actor
transport, then use `createAtomicDocumentEngine` and
`createBindleDocumentRecordScope` to hand applications only their record grants.
The standalone mapper does not attach that scope to an application automatically.

To bind the document actor directly to an HTTP application, use the shared-pool
composition. The host provides the exact Bindle graph, verified actor transport,
source fence, and record authorization. Dataset administration remains with the
host; the application receives only its declared read and write port.

```ts
import { bindle, sessionReplay } from "@hobo/bindles";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import {
  createRivetHttpDocumentApplication,
  createRivetHttpDocumentMappers,
} from "@hobo/iac-alchemy-rivet";
import { setup } from "rivetkit";

const application = createRivetHttpDocumentApplication({
  actorName: "web",
  document: orders,
  graph: host.bindleDocumentGraph("shop", "web"),
  client: host.documentClientOptions(orders),
  verifyScope: (claim) => host.verifyDocumentTransport(claim),
  authorizeRecord: (claim) => host.authorizeDocumentRecords(claim),
  authorizeHttp: (claim) => host.authorizeRequest(claim),
  application: (records) => async () => Response.json(
    await records.read({ dataset: "orders", tenant: "tenant-a", key: host.encodedOrderKey("order-1") }),
  ),
});
const definition = bindle("shop", (b) => {
  const ordersResource = b.data().allow("read", "write");
  return {
    orders: ordersResource,
    web: b.web(application.http.entrypoint)
      .with(sessionReplay({ enabled: false }))
      .dependsOn(ordersResource),
  };
});
const registry = setup({ use: { orders: orders.actor, web: application.http.actor } });
const mappers = createRivetHttpDocumentMappers({
  bindleName: "shop",
  application,
  ...host.applicationPoolSource({ application, registry }),
  verifyPool: (claim) => host.verifyPool(claim),
});
const deployment = mapBindleToAlchemy(definition, mappers, {
  assessRequirements: (requirements) => host.assessRequirements(requirements),
});
```

The mapper checks the application, graph, grants, source and registry together,
then inventories the shared pool once. The host must provision the dataset and
ensure its pricing model covers the shared pool and its durable storage. The
local Rivet engine test exercises the mapped entrypoint; it does not establish
production availability or billing behavior.

The finite `RivetDocumentBinding` model checks mapping, deadlines, dispatch,
commit, revocation and disclosure. It includes denial or expiration before
dispatch, and an unknown result from a lost response that may precede a later
commit. Mutation and reachability checks exercise the guards and the late-commit
scenario. The model assumes the host's attestations and does not verify the
implementation or Rivet's production behavior.

Scope and record authority callbacks are synchronous. If either returns an
object or a promise, the decision is denied and that authority slot is
quarantined for the lifetime of the application; repeated invalid decisions
cannot create unbounded in-flight authority work. Recreate the application
with a corrected callback to restore the quarantined capacity.

`createRivetDocumentRecordBinding` also composes with
`createRivetBindleMessagingApplication`. Supply the same Bindle graph and the
host-verified document transport, then pass the binding in `documents`. The
application receives named, grant-scoped topic, queue, document, key-value and
bucket ports:

```ts
import { createRivetDocumentRecordBinding, createRivetKvRecordBinding, createRivetBucketRecordBinding } from "@hobo/iac-alchemy-rivet";
import { createRivetBindleMessagingApplication } from "@hobo/iac-alchemy-rivet/bindle-messaging";

const documentBinding = createRivetDocumentRecordBinding({
  actorName: "web",
  document: orders,
  graph: host.bindleDocumentGraph("shop", "web"),
  client: host.documentClientOptions(orders),
  verifyScope: (claim) => host.verifyDocumentTransport(claim),
  authorizeRecord: (claim) => host.authorizeDocumentRecords(claim),
});
const kvBinding = createRivetKvRecordBinding({
  actorName: "web",
  resourceName: "settings",
  graph: host.bindleDocumentGraph("shop", "web"),
  storage: host.settingsActor,
  transport: host.settingsTransport,
  maxInFlight: 8,
  timeoutMs: 5000,
  verifyScope: (claim) => host.verifyKvScope(claim),
  verifyKv: (claim) => host.authorizeKv(claim),
});
const bucketBinding = createRivetBucketRecordBinding({
  actorName: "web",
  resourceName: "assets",
  graph: host.bindleDocumentGraph("shop", "web"),
  storage: host.assetsActor,
  transport: host.assetsTransport,
  maxInFlight: 8,
  timeoutMs: 5000,
  verifyScope: (claim) => host.verifyBucketScope(claim),
  verifyBucket: (claim) => host.authorizeBucket(claim),
});
const composition = createRivetBindleMessagingApplication({
  ...host.topicAndQueueOptions,
  documents: [documentBinding],
  kv: [kvBinding],
  buckets: [bucketBinding],
  application: (topics, queues, documents, kv, buckets) => async () => {
    const record = await documents.document("orders").read({
      dataset: "orders", tenant: "tenant-a", key: host.encodedOrderKey("order-1"),
    });
    const settings = await kv.store("settings").get("greeting");
    const asset = await buckets.bucket("assets").read("logo");
    return Response.json({ record, settings, asset });
  },
});
```

The shared mapper validates each captured grant and the exact registry, then
emits one `Rivet.DurableObject` for the pool. Its `verifyPool` claim includes
`documentBindings`, `kvBindings` and `bucketBindings`, so the host can attest each actor and its
semantic digest as well as the topic bus. The source fence must cover the entire
executable closure, and the pricing model must cover the shared pool and all of
its storage and requests. The bounded `BindleComposedMapping` model checks
one-resource accounting and agreement of grants, registry, graph and bindings;
it is an abstract model of those decisions, not a proof of the Rivet runtime.

The `queues` list may be empty when the Bindle has no queue dependency. The
mapper only exposes a queue mapper when a queue is captured, and only exposes a
data mapper when a document binding is captured. Key-value bindings are optional,
and their mapper reports the synchronous WASI
limitation. The captured actor and transport must address the same isolated store.
Topics are optional as well;
the topic bus actor is still part of this composition and must be included in
host attestation and pricing even when no topic is declared. Its scope and
metadata authorities must remain valid for application startup.

A named job can also share the verified messaging pool. Declare it as a Bindle
dependency and opt out of session replay until a replay implementation is
available:

```ts
const shop = bindle("shop", (b) => {
  const events = b.topic().allow("publish");
  const worker = b.job().with(sessionReplay({ enabled: false })).allow("submit");
  return {
    events,
    worker,
    web: b.web().with(sessionReplay({ enabled: false })).dependsOn(events, worker),
  };
});

const application = createRivetBindleMessagingApplication({
  ...host.messagingOptionsFor(shop),
  jobs: [{
    resourceName: "worker", job: host.workerActor,
    transport: host.workerTransport, maxInFlight: 8, timeoutMs: 5000,
  }],
  verifyJob: (claim) => host.authorizeJob(claim),
  application: (_topics, _queues, _documents, _kv, _buckets, jobs) => async () =>
    Response.json(await jobs.job("worker").submit({
      attemptId: "attempt_1234567890123456", payload: new Uint8Array([7]),
    })),
});
const deployed = bindRivetBindleTopicEntrypoint(shop, application.application);
const mappers = createRivetBindleMessagingMappers({
  ...host.mapperOptionsFor(application),
  application,
});
const resources = mapBindleToAlchemy(deployed, mappers, {
  assessRequirements: host.assessRequirements,
});
```

The host supplies the Rivet actor, transport, messaging options and synchronous
job authority. The mapper checks the declared grants and actor registry and
inventories the shared `Rivet.DurableObject` once. A supplied pricing model
must cover the pool, its storage and job activity; individual submissions do not
perform budget admission. Submission returns `accepted`, `rejected`, or
`unknown`. Verified native delivery can recover a lost receipt, but a pending
attempt with no verified delivery stays unknown. Job completion is not reported;
handlers must tolerate native delivery retries. The bounded models describe
these decisions under their stated assumptions and do not prove Rivet itself.

Recurring schedules can share the same application pool. Add `clock: b.schedule()`
to the Bindle and make the application depend on it, then supply its actor and
transport as another captured dependency:

```ts
const application = createRivetBindleMessagingApplication({
  ...host.messagingOptionsFor(shop),
  schedules: [{
    resourceName: "clock", scheduler: host.clockActor,
    transport: host.clockTransport, maxInFlight: 8, timeoutMs: 5000,
  }],
  verifySchedule: (claim) => host.authorizeSchedule(claim),
  application: (_topics, _queues, _documents, _kv, _buckets, _jobs, schedules) =>
    async () => Response.json(await schedules.scheduler("clock").every({
      scheduleId: "nightly", everyMs: 5000n,
    })),
});
```

Schedule registration returns `ok`, `denied`, or `unknown`. The Rivet adapter
requires an interval of at least five seconds and explicitly denies jitter and
an explicit start time. The pool pricing model must cover scheduled activity;
individual schedule registrations do not perform budget admission.
