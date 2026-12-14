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
Call `controller.endpoint(credentials, identify)` on the controller.
Bind that returned HTTPS server only to the approved management network
and close it during teardown. Both sides need a CA bundle, certificate and
private key in memory from their own secret provider. Use different
certificates. Resolve the client certificate to a current host, tenant and
principal from an authorized registry on every request. Reject revoked
identities. This endpoint accepts only TLS 1.3 with a trusted peer and a
bounded Protobuf HostLease, and has no workload command or shell channel.

On the host, await
`HostController.maintainHeartbeat(credentials, controllerOrigin, lease, stop.signal)`
with an operator-configured HTTPS origin and an AbortController named `stop`.
It contacts the controller immediately, then every 15 seconds after success.
On transport failure it doubles the retry delay from one second up to 15
seconds. Only one request is in flight. Refusal and expiry end the loop and
require fresh approval. Call `stop.abort()` on shutdown to cancel the active
request or timer. This agent never starts or stops the workload. For an
external scheduler use the single-request `HostController.sendHeartbeat`. Close the controller server
and retire managed client credentials when the owner revokes access.
A lease is a generation marker, never a bearer credential. No inbound listener
is necessary. The controller marks automation unavailable after 30 seconds
of silence. Reconnect with a fresh approval before the five-minute lease
expires. Review and approve `revoke` to retire the managed session. Revocation
retains a durable tombstone to fence older generations. No installer, firewall
mutation, data deletion or workload stop runs here.

Build management, then from the workspace root run
`node --import ./test/setup/install-sqlite-provider.ts packages/internal/core/management/model/check-host-channel.mts`
with OpenSSL 3 and Z3 installed. This manual drill issues ephemeral credentials
in memory, binds only to loopback, checks three incorrect identities, a trust
failure, a controller disconnect, reconnection and revocation. It closes the
server and in-memory database. The host proof requires a reachable example,
eight unsatisfiable violations and twenty distinct mutations with counterexamples.
The solver assumes authenticated identity and correct digest comparison.
The loopback test checks the actual TLS integration separately.

The generated operations CUE parser checks host samples and lease fields.
Protobuf carries the persisted lease. Replaying an identical approved change
returns the same generation while a new decision checks the current revision
under a SQLite write lock. Run `z3 model/host-lease.smt2` for one satisfiable
witness and eight unsatisfiable violations of generation fencing, heartbeat,
approval, retry and replay rules over integers. The model assumes trusted identity
and digest comparison. The database restart test exercises the actual code.
The Station HTTP Pact is unchanged. Managed remote host support requires a
verified owner channel and a live removal drill.

Approval creates an enrolled, disconnected session. The agent must prove
the tenant, host and principal and send a valid heartbeat before automation
is available. Reconnecting clears any prior heartbeat. The observable
last-seen value remains absent until contact. A sample before issuance,
after expiry, or earlier than the previously accepted heartbeat is refused.
The loopback drill also stops the host agent during contact and confirms that a revoked lease cannot restart it.
