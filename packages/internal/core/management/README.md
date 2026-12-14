# `@hobo/management`

Pure Station / Rail / Connection / broker-status management functions.

Shared by:

- `hobo station` / `hobo connection` CLI
- MCP control tools
- `@hobo/ui-control-api` (local HTTP + SSE for Station management)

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

## Existing host enrollment

Use `@hobo/management/operations` from an authenticated controller. Call
`inspectLocalHost(dataDirectory, verifiedPrivateIngress)` on the host, with
ingress false unless verified. It reads the Node runtime, architecture, CPU
parallelism, free memory and filesystem capacity without changing the host.
These measurements are a snapshot, not a reservation. Call
`assessHost(sample, requirements)` to see blockers. An absent sample means
the host is unreachable.

Pass an opened HoBo SQLite connection and an owner authorization function to
`new HostController(db, authorize)`. Supply tenant, host and authenticated
principal from the owner session. The callback must check the entire decision
against an unexpired approval held outside the host. Never accept a caller's
digest as authorization. Show `review(scope, "enroll", requirements, sample)`
to that owner and submit the same snapshot to `change` after approval.
Send heartbeats over the authenticated outbound channel every 15 seconds.
A lease is a generation marker, never a bearer credential. No inbound listener
is necessary. The controller marks automation unavailable after 30 seconds
of silence. Reconnect with a fresh approval before the five-minute lease
expires. Review and approve `revoke` to retire the managed session. Revocation
retains a durable tombstone to fence older generations. No installer, firewall
mutation, data deletion or workload stop runs here.

The generated operations CUE parser checks host samples and lease fields.
Protobuf carries the persisted lease. Replaying an identical approved change
returns the same generation while a new decision checks the current revision
under a SQLite write lock. Run `z3 model/host-lease.smt2` for one satisfiable
witness and four unsatisfiable violations of generation fencing, heartbeat,
approval and replay rules over integers. The model assumes trusted identity
and digest comparison. The database restart test exercises the actual code.
The Station HTTP Pact is unchanged. Managed remote host support requires a
verified owner channel and a live removal drill.
