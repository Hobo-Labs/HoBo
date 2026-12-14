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

## Previewing a domain change

Import `routeTable`, `previewRoute` and `routeChanges` from
`@hobo/management/operations`. Supply authenticated project scope, the
ingress inventory and verified network capabilities. No sample request is sent.
Longest segment prefix wins. Ties and cross-environment ownership conflicts
block routing. A private or unverified match cannot fall through to public root.

Use `new DomainChange(authority).review(intent)` before making a DNS change.
The authority reads the tenant's provider records including TTL and revision,
the TXT challenge, renewal state, current route revision and a verified HTTPS
body probe. A manual operator can follow the displayed CNAME instructions
after proof and ownership checks. Refresh the review after propagation.
The approved path calls `apply(intent, digest)`. The authority must verify
the owner decision, conditionally replace only the owned record at the
reviewed revision, and compare the DNS and route revisions again when
committing the traffic switch. Store the original rollback record with the
approval. A null prior record means remove only the newly created record.
Keep the old route until HTTPS verifies. No automatic deletion runs here.

Run `node model/check-domain.mts` for a successful witness and two unsatisfiable
negations covering publication prerequisites and pairwise precedence. Eight changes to the model must each produce a counterexample.
The model assumes authentic observations and atomic provider operations.
The in-process SDK exercises changed ownership, records, expiry, certificate
failure and propagation. Existing Station wire contracts stay unchanged.

Call `observeIngress(intent, endpoint)` from the owner-authorized observer,
using the address, port, body SHA-256 and optional private CA from trusted
host inventory. Never accept a probe address, trust root or expected digest
from a browser. This reads the TXT challenge and sole CNAME from DNS. It
sends an HTTPS GET only after both match, to that fixed IP with certificate
and name validation, a five-second deadline, a 1 MiB body limit and no
redirects. `httpsHealthy` requires a complete HTTP 200 with the reviewed
body hash. A resolver failure cannot count as propagation. Preserve the
provider's ownership, TTL, route and revision checks independently.

For a provider with no conditional writes, use `manualDomain` with the
existing `DnsProvider.list` port, a fixed tenant, environment, delegated
subdomain, zone and trusted ingress endpoint. The operator's independent
inventory must verify the complete zone and host ownership, certificate
state and current DNS and route revisions. A truncated provider page is
never evidence of vacancy. Missing owned records, ambiguous destinations
and conflicting record types block switching. This adapter never calls
provider upsert or remove. Record the rollback before changing DNS, apply
the approved CNAME manually, refresh the review and approve the observed
state again. The route owner must conditionally switch only while those
same revisions and the authorization remain valid.

Run `node model/check-domain-ingress.mts` after building management with
OpenSSL available. It serves a disposable loopback address, verifies the
hostname and response and refuses a mismatched certificate, missing trust
or different content. No public DNS changes are made.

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
ten unsatisfiable violations and twenty-five distinct mutations with counterexamples.
The solver assumes authenticated identity and correct digest comparison.
The loopback test checks the actual TLS integration separately.

The generated operations CUE parser checks host samples and lease fields.
Protobuf carries the persisted lease. Replaying an identical approved change
returns the same generation while a new decision checks the current revision
under a SQLite write lock. Run `z3 model/host-lease.smt2` for one satisfiable
witness and ten unsatisfiable violations of generation fencing, heartbeat,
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


The authorization callback must return the boolean `true` synchronously.
A Promise cannot grant authority. The controller stores observed expiry
in the matching lease row before processing a replay. Expiry clears the
last contact and prevents an earlier wall clock or a controller restart
from restoring that generation. A new owner-approved generation can
connect. The same database schema retains this state across restarts.

A rejected certificate, invalid request or stale lease grants no contact.
An unavailable database returns HTTP 503 and the host backs off within
the lease. The channel drill uses two independent connections to exercise
the blocked writer and retry, then removes the private database. The clock
model assumes durable SQLite writes and represents only literal approval
as 1. Other authority values deny access.
