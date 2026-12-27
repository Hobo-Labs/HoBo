# `@hobo/runtime-dapr`

Optional **Camp runtime / component-host adapter** realizing HoBo ports onto **Dapr** building blocks:

| HoBo port / primitive | Dapr realization |
|---|---|
| `ActorHost` / `defineActor` | Virtual actors + placement + reminders |
| TypeScript `Messaging` client | Pub/sub (incl. `pubsub.kafka`) |
| Workflows / steps | **Activity-name mapping only** (permanent non-goal: full engine parity) |

The client does not implement the native asynchronous `hobo:durable-messaging` component interface.

**ADR-0031 stands:** in-process wasm remains the default preferred path. Dapr is **opt-in** via Camp `runtimeRequirements: ["dapr"]` or explicit wiring.

## Fidelity

- No `DaprSidecarClient` → `fidelity: "simulated"`.
- Client injected → messaging reports `fidelity: "live"`. The actor host always
  reports `"simulated"`, because its leases and state never leave the process.
- `live: true` without client → throws.

```ts
import {
  createDaprRuntimeHost,
  createInMemoryDaprClient,
} from "@hobo/runtime-dapr";

const bundle = createDaprRuntimeHost({
  tenantId: "acme",
  campId: "prod",
  client: createInMemoryDaprClient(),
});
// bundle.messaging.fidelity === "live"
// bundle.actors.fidelity === "simulated"
```

## Actor leases and state

`createDaprActorHost` keeps leases, fences and events in process memory, with or
without a client; a client only registers reminders. Another process does not see
these leases, and a restart loses the state. `ActorHost` calls return at once,
so this host cannot wait for a sidecar.

`createDaprActorJournal({ config, stateStoreName })` is for actors that several
processes use or that must survive a restart. It keeps the lease, fence and
events in a Dapr state store through the sidecar's HTTP API, and implements
`AsyncActorLeaseHost` with `append` and `read`:

```ts
const journal = createDaprActorJournal({ config, stateStoreName: "actorstate" });
const lease = await journal.acquire("Cart/1", { holderId: "worker-a" });
await journal.append("Cart/1", lease, {
  eventId: "order-1",
  expectedRevision: 0,
  event: { type: "item.Added", sku: "hat" },
});
```

- The state store must support ETags. Every change to an actor is one write to its
  head record, conditional on that record's ETag, so the store refuses a
  superseded holder even when its clock is wrong. The head carries the newest
  event; the next append first copies it to its own key. The journal uses no
  state transactions: on Redis, `daprd` 1.19.0 and earlier keep part of a
  transaction they refuse. Clocks decide only when a lease has expired: keep them
  synchronised, or a lease can pass on early.
- An event is limited to 1 MiB of JSON with its `eventId`, and a lease to 24 hours.
- For a sidecar with `DAPR_API_TOKEN`, pass a `fetch` that adds the
  `dapr-api-token` header.
- State encryption is untested. Do not turn on `primaryEncryptionKey` for this
  store.
- Every process must use the same Dapr app id or a component `keyPrefix` they
  share. Dapr prefixes keys with the app id by default, so two app ids have
  separate leases. Tenant and camp are part of each key.
- When a write fails, the journal reads the store to learn whether it took
  effect. When `DaprStateError.requiresReconciliation` is true it could not
  tell; when false, nothing was written. After an unknown outcome, repeat the
  append with the same `eventId` and `expectedRevision`: an event already
  recorded returns its revision with `duplicate: true`.
- An acknowledged event is as durable as the store. For Redis or Valkey, set
  `appendonly yes` and `appendfsync always`; asynchronous replication can still
  lose acknowledged writes in a failover.

`test/actor-journal-live.test.ts` runs the shared cross-process suite against
two `daprd` sidecars and a Redis-protocol store: processes competing for one
lease, a host killed during a write, and the store and sidecars killed during a
write. `test/actor-journal-faults-live.test.ts` loses single requests and replies
between the journal and a real sidecar. Both need `HOBO_DAPRD_BIN` and
`HOBO_VALKEY_SERVER_BIN`, the paths of the two server binaries, and are skipped
without them. They listen on ports from 20000 to 32767, below the range Linux
uses for outgoing connections. No other state store has been tested.

Within one host, each key has one live lease and a fence that rises on every
grant. An append is refused when its lease was released, expired, superseded or
granted for another key. Appended events are copied. The package runs the shared
`ActorHost` and messaging suites from `@hobo/testing-conformance`.

## App ids and private components

`tenantScopedAppId` joins tenant, camp and app as `acme--prod--orders`. Start
`daprd` with this value (`config.appId`) as its `--app-id`: generated components
list it in `scopes`, and a sidecar with another id does not load them. Any
character other than a letter, a digit or a single inner `-` is escaped, so
`acme.com` becomes `acme_2e_com`. On Kubernetes, Dapr names a Service
`<app-id>-dapr`, so `mode: "kubernetes"` refuses an id that does not start with a
letter or is not at most 58 lowercase letters, digits and hyphens. Earlier
versions joined the parts with dots, which `daprd` refuses.

A name that already has the form `tenant--camp--app` for this tenant is kept.
Its parts are escaped only where they are not escaped yet, so `acme--prod--a.b`
and `acme--prod--a_2e_b` are the same id. Pass the bare app name to have an
underscore in it escaped.

A generated Kafka component carries `fromBinding:` references. `daprd` does not
resolve them; replace them before you load the component.

`servePrivate` serves in-process handlers. It throws and names the component when
one has no handler.

## Component YAML

Generate Dapr component YAML (no hand-written secrets). Every name, type,
version, metadata key and value, and scope is written as a double-quoted YAML
scalar by `quoteYamlString` from `@hobo/core/source-literals`, so a value
cannot add keys or list items to the component. `parseDaprComponentSpec` builds
the metadata map with `Object.fromEntries`, so a key such as `__proto__` stays data:

```ts
const yaml = bundle.generateKafkaPubsubYaml("fromBinding:kafka-bootstrap");
```

## Modes

Await messaging `ack` and `nack` directly. A timeout or sidecar failure is an
unknown settlement outcome and blocks another settlement for that delivery in
the adapter instance. `settlementTimeoutMs` sets a positive deadline of at most
30 seconds. The sidecar interface does not carry a provider lease token, so the
host must provide any cross-process fencing and recovery its deployment needs.

The adapter reports `deadLetter: false` and rejects dead-letter topic
configuration. When a subscription handler exhausts its attempts, `subscribe`
throws `MessagingDeliveryExhaustedError` without acknowledging that delivery.
The error includes the lease, the number already handled, and the remaining
leased messages in the batch. The host must decide how to recover or transfer
them; an expired lease can allow redelivery.
Attempt limits depend on the sidecar supplying a durable, accurate delivery
count; the adapter does not persist that count across sidecar restarts.

- **self-hosted:** `dapr run` / local daprd (`HOBO_DAPR_ENDPOINT`)
- **kubernetes:** sidecar injector annotations (control-plane emits; this package generates component YAML)

## Doctor

`diagnoseDaprReadiness()` feeds `hobo doctor`. Absent Dapr → fidelity=`simulated` unless a client is injected.

## Runtime host contract

`contracts/runtime-dapr-boundary.pact.json` records what the runtime core
relies on: the offline ensure report, the lease with its fence token and the
refusal of a second writer. `test/runtime-dapr-boundary.pact.test.ts` replays
it against `createDaprRuntimeHost`.

## Permanent non-goals

- Full Dapr workflow engine parity (activity-name map is the supported surface)
- Every Dapr building block beyond actors + pub/sub messaging
- Replacing the default in-process wasm component-host

## Testing

The package `typecheck` covers every file under `test/`.
