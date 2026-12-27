# @hobo/cloud-local

Definitions and the down loop for the localhost Yard. This package declares
`ResourceDefinition` semantics (`hobo.resource-definition`) for the
seeded `yard:local` products that have a real engine in
`@hobo/runtime-local`, so a composed local deploy can *select* local
products with no cloud account, key, or call in reach.

**Local L2 definitions: 4/9 seed products** (6/11 seed profile rows).

The denominator is the localhost seed in `@hobo/yards`
(`seedLocalhostYard`, ADR-0157) with every host capability present: nine
distinct `local:*` products over eleven profile rows. The
`first-party-catalog.test.ts` suite in `@hobo/cli` derives both sides from the
seed itself — claimed products plus `LOCAL_ENGINE_GAPS` must equal the seed
exactly.

## Claimed (engine traced in `@hobo/runtime-local`, 2026-11-08)

| Definition | Seed product | Profiles | Engine |
|---|---|---|---|
| `local.node-http-server/v1` | `local:node-http-server` | `api.http/v1`, `webhook.inbound-http/v1` | `createRuntimeLocalComponentHost` — `handleHttp` over the WASI HTTP incoming handler |
| `local.sqlite-file/v1` | `local:sqlite-file` | `data.sqlite/v1`, `data.relational/v1` | `createRuntimeLocalEventStore` over `SqliteJournal` + the `@hobo/data-eventstore-sqlite` Node driver |
| `local.in-memory-queue/v1` | `local:in-memory-queue` | `queue.at-least-once/v1` | `createLocalQueue` — leased delivery, idempotent enqueue, in-memory |
| `local.in-process-worker/v1` | `local:in-process-worker` | `service.worker/v1` | `createLocalRuntimeHost` — in-process fetch handlers, no OS sandbox |

## Taking local resources down

Every claimed product declares `supportsRevocation: true` because
`createLocalDownLoop` can remove what a host created. Register one realization
for each resource, then call `down()`:

| Realization | What `down()` does |
|---|---|
| `localHttpServerRealization(logicalId, server, teardown?)` | Stops listening, gives open responses 5 seconds to finish (a fourth argument changes it), closes every connection, upgraded ones included, then calls `teardown`. Pass the component host's `teardownComponent` there. A server that already listens is refused, because connections made before the realization could not be closed. |
| `localSqliteFileRealization(logicalId, file, close?)` | Calls `close`, then deletes the `-wal`, `-shm` and `-journal` files and `file` itself. A symbolic link is refused, because the store behind it would stay. |
| `revocableQueueRealization(logicalId, queue)` | Stops deliveries, waits for the message `handle` is processing and drops the queue. Every operation of the returned `handle` then fails. |
| `revocableWorkerRealization(logicalId, handler, close?)` | Refuses new requests, waits until every running handler has returned, drops the handler and calls `close`. |

Resources go in reverse order of registration. One counts as revoked only after
it was observed gone. A resource that could not be removed within the time
limit (30 seconds each, `createLocalDownLoop(timeoutMs)` changes it) appears in
`remaining` with the reason, does not stop the others, and is tried again by the
next `down()`. While the first attempt is still running, the next `down()` waits
for it instead of starting a second one. If removal finishes after the deadline,
the next run reports that success without deleting a replacement at the same
path. Custom realizations must register a physical name in the format returned
by `deterministicLocalResourceName`.

`teardown` and `close` must also succeed on a resource that is already closed.
Three things are not waited for, so stop them first if they use a resource you
registered: a message a consumer took with `dequeue`, a response body a worker is
still streaming, and an HTTP handler that runs on after its connection closed.

Open the database at the path you pass to `localSqliteFileRealization`:
`createRuntimeLocalEventStore({ dataDir, dbPath })` uses its own file name when
`dbPath` is missing. `localSqliteFilePath(directory, logicalId)` depends only on
its arguments, so a new process can delete a store a crashed one left. A file
that is already gone counts as revoked.

Give callers the `handle`, never the queue or handler behind it: a caller that
holds the original keeps it. A process that opened the SQLite file on its own
keeps its open copy until it closes it, so pass the `close` of every connection
the host opened.

## Not claimed (seed products with no local engine)

`local:filesystem-bucket`, `local:in-memory-kv`,
`local:in-memory-secret-locator`, `local:in-memory-topic`, and
`local:static-file-server` are exported as `LOCAL_ENGINE_GAPS`, each naming
the engine that would have to exist in `@hobo/runtime-local`. Selection over
this catalog returns no winner for their profiles — refused, never silently
substituted. The seed's own unavailable profiles
(`secret-ref.dynamic-resolution/v1`, `topic.durable-log/v1`) are likewise
never claimed.

## Honest non-claims

- **No engine or apply loop.** The
  single local engine owner is `@hobo/runtime-local`. `executorRef` values
  name those engines. HoBo CD refuses local delivery with
  `RESOLVER_PRODUCT_UNSUPPORTED` until a local delivery resolver and
  apply executor are wired in.
- **Not L2-live.** Nothing here ran the six lifecycle cases against real
  local processes. Conformance refs end `@engine-traced@2026-11-08` and the
  shipped constants carry `conformance: "unknown"`,
  `evidenceSignatureValid: false`, and no evidence expiry — station-local
  evidence is injected by a composition that verified it, through
  `createLocalDefinitions(overrides)`. Until then selection refuses these
  products, which is the point.
- **No claim ceremony, no `replace`.** The station operator already owns
  local resources (`claimActionCount: 0`); a stack replaces by
  delete+create. No secret material is minted anywhere in this package.
- **Fidelity is stated, not smoothed over.** The queue is in-memory
  (`persistent: false`, data discarded on restart); the worker runs
  in-process handlers with no sandbox boundary; the SQLite product's typed
  data client is a later layer's work, so it produces no binding profiles.

Physical names are deterministic: `deterministicLocalResourceName` derives
`hobo-local--<product>--<logical>` purely from its inputs and refuses
path-shaped logical ids rather than sanitizing them into a different name.

## Testing

`test/revocation.test.ts` runs the down loop against a listening HTTP server and
SQLite files on disk.

The package `typecheck` covers every file under `test/`.
