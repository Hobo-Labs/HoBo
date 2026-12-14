# `@hobo/management`

Pure Station / Rail / Connection / broker-status management functions.

Shared by:

- `hobo station` / `hobo connection` CLI
- MCP control tools
- `@hobo/ui-control-api` (local HTTP + SSE for Station management)

## Reattach a controller after host loss

Use `createControlRecovery(store, tenant, controller, authorize)` with one independently durable event journal. It must support atomic append and queue effects, expected revisions, monotonic bigint fences and stream heads. Keep its partition independent of the controller host. Never run replacements against separate copies of a partition. A checkpoint alone cannot recreate a lost journal.

Call `initialize(holder, resources, policyDigest, cursor)` once. The authorization callback must authenticate the holder against the tenant, controller and pinned policy, then read the provider inventory. Return only nonsecret stable references or reject the request. Give the journal no credentials. Use opaque nonsecret identifiers for the holder, occurrence, cursor and provider resources. Protect the full inventory as operator data.

For each scheduled occurrence call `queue(occurrence, resource, cursor)` with a stable unique ID, then `dispatch(occurrence)`. Dispatch records the occurrence and sends its queue effect atomically. The consumer must deduplicate delivery retries with the supplied idempotency key before acknowledging the message. The lease controls dispatch. It cannot make an arbitrary provider action exactly once.

Store the `checkpoint()` report and its independently approved digest after each change. On a clean replacement host reopen the same authority and call `recover(newHolder, report, approvedDigest)` with a fresh identity. Verify the returned cursor, resources and pending IDs. Resume through the returned writer. A successful claim increments the owner epoch and fences older writers. If recovery returns read-only, inspect the journal, check authority and inventory, then review a fresh checkpoint before retrying. Never reset a stale epoch or recreate a missing resource automatically.

The package typecheck and `test/control-recovery.test.ts` exercise disposable SQLite recovery after enqueue, resource drift, authorization failure, damaged evidence, replay gaps, competing owners, stale tokens, one durable queue delivery and teardown. Workload files and application database recovery have separate lifecycles.

## Usage

```ts
import {
  createManagementContext,
  stationInit,
  stationStatus,
  connectionCreate,
  projectYardSnapshot,
} from "@hobo/management";

const ctx = createManagementContext({ hoboHome: "/tmp/hobo-home" });
const init = stationInit(ctx, { name: "local", tenant: "local" });
const snap = projectYardSnapshot(ctx, { stationId: init.data!.stationId });
```

## Gates

- `pnpm --filter @hobo/management test`
- Architecture: protobuf/CUE under `data-models/`, PACT under `contracts/pacts/`
