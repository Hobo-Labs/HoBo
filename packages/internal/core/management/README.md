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

## Project health and incident history

Use `projectOperations(scope, allowed, history, now, through)` from
`@hobo/management/operations` on a project-scoped sequence. The source joins
`deploymentViewProjection` and `topologyViewProjection` for each release.
Pass only authenticated Yard availability, verified probe results and
signed-feed verdicts from trusted ingestion. Each binding edge points from
a consumer to its dependency. Route and storage names are operator labels,
never endpoints. Replaying to a prior sequence reconstructs the incident at
that point. Use the observation-time clock for a historical drill. A gap or
unreadable Yard prevents a healthy verdict. Probes expire after one minute.
An advisory older than 24 hours is stale. Only a verified healthy release of
an explicitly fixed image records a fix. Prior exposure stays in the audit.

Feed one project per `IncidentStream` in authoritative ordinal order. Supply
the existing `NotificationPort`. Late duplicates are ignored and missing
ordinals are reported. The default window is 512 events with a hard cap of
4,096. Resume with the returned cursor. Request identifiers are hashed.
Pass only public revision and service IDs. The third failure for a service
and revision in a minute within the last 20 requests triggers an alert with
a stable delivery ID per minute. The delivery adapter must deduplicate that
ID across restarts. An ambiguous result remains unknown. Restart the read
from the latest window if the source cursor moved backwards.

The projection consumes typed in-process rows, not a new persisted command.
The existing control-plane Protobuf records and the management CUE parser
supply the identities. `node model/check-incidents.mts` checks a success witness and
three unsatisfiable claims covering freshness and scope, retention and
monotone ordinals, and cursor gaps. Seven changes to the model must each produce a counterexample. The API must authenticate every read,
including exports. No probe, notification or refresh authorizes a deployment.
