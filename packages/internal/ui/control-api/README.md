# `@hobo/ui-control-api`

Local-first control-plane HTTP + SSE adapter for local Station management.

```ts
import { createControlApiServer } from "@hobo/ui-control-api";

const server = await createControlApiServer({
  hoboHome: process.env.HOBO_HOME ?? `${process.env.HOME}/.hobo`,
  port: 8790,
});
// GET http://127.0.0.1:8790/v1/yard/snapshot
// GET http://127.0.0.1:8790/v1/yard/stream  (SSE)
```

CLI: `hobo serve control` or programmatic start above.

PACT: `contracts/pacts/control-api.pact.json`

## Project operations

Supply a `projects` reader when starting the control server. For each request,
authenticate against the owner session, resolve the authorized tenant,
environment and project server-side, and return its `scope`, `allowed`
function, `now` in Unix milliseconds, `facts` and `stream`. The reader
returns undefined for a missing session or project. Never trust client
tenant or principal headers as identity. Return the synchronous boolean
`true` from `allowed` only while the current grant covers this exact scope.
The handler rejects promises, missing grants and scope changes. It rechecks
access before reading inventory, when opening a stream and before sending
a response, including redirects and downloads. Keep this server behind
authenticated ingress. An absent mount serves no project data.

Use `projectOperations` source facts and an `IncidentStream` per authorized
scope from `@hobo/management/operations`. Feed only verified inventory labels
and observations. Materialize a bounded project history before returning
the session. The handler refuses more than 100,000 rows or conflicting
sequences. It writes no read model or commands.

The overview and active revision use the current server clock. An archived
revision replays events up to the next release, excluding that release.
It evaluates freshness at the latest observation for that project during
the revision, capped by the next release time and the server clock. The
browser labels archived health and links to current health. An archived
JSON snapshot carries `hobo-health-as-of` in Unix milliseconds. Request
windows continue to show events filtered by revision and service.
Check current probes before routing traffic. Incomplete history and
unknown probes need verification.

The browser displays UTC times. When every service uses the Yard resource
namespace, labels omit the shared prefix. Links and exports retain exact IDs.

Open `/projects/{project}` for health, advisory history and a dependency list.
Follow a revision and service for request history. The stream pauses between
requests. Resume advances by the returned cursor. Missing samples and a
restarted stream remain visible. Choose Latest window to restart. The
bounded export contains digests and counters, never raw request details.
The same read paths with a `/v1` prefix serve JSON. Only the service route
accepts `after` and its JSON version accepts `export=1`. See the mounted
OpenAPI paths, `data-models/projects.{cue,proto}` and
`contracts/pacts/control-api-projects.pact.json`. Unknown, forbidden and
expired sessions have the same empty response. If access fails, verify
the reader's scope, cursor, grant and source history before retrying.

To resolve the owning change link in a route review, pass
`Object.assign(readSession, {resolveChange})` as the project reader.
For each authenticated request, resolve a unique change ID to its tenant,
environment, project and release revision using the operator's change
ledger. Return undefined for an unknown, inaccessible or ambiguous entry.
A request to `/projects/changes/{change}` verifies the project grant, scope
and release history again before navigating to that exact revision. A
withdrawn grant, missing release or partial history yields an empty 404.
The response never accepts a redirect URL from the caller.

## CD surface under `/v1/cd/`

Pass `cd` to mount HoBo CD's read API, SSE fact stream and agent delivery
feed. The mount is typed structurally (`CdHttpMount`: `pathPrefix` plus
`handle(request, signal)`, the delivery-feed shape), so this package has no
build-time dependency on `@hobo/cd-core`; composition passes
`createCdControlApi(...)` from `@hobo/cd-core/service`:

```ts
const server = await createControlApiServer({
  hoboHome,
  cd: createCdControlApi({ store, tenant, now, cd, topology, service, telemetry }),
});
// GET  /v1/cd/pipelines/shop, /v1/cd/camps?condition=READY, /v1/cd/stream (SSE) …
// POST /v1/cd/leases, GET /v1/cd/feed …   (agents, DPoP-authenticated by the feed)
```

The server passes method, path with query, lower-cased headers and the raw
body (≤ 8 MiB, else 413) through; streams async-iterable bodies chunk by
chunk; aborts the handler when the client disconnects; and merges the mount's
OpenAPI paths and schemas into `/v1/openapi.json`. Without `cd`, `/v1/cd/` is
a plain 404. Routes, envelopes, typed failures and the runbook:
[`packages/internal/cd/core/src/service/README.md`](../../cd/core/src/service/README.md). PACT:
`contracts/pacts/control-api-cd.pact.json`; envelope and view shapes: the
`Cd*` messages in `data-models/control_api.{proto,cue}`.

### Runbook

- **`/v1/cd/*` returns 404 `not-found` from the control API.** No `cd` mount
  was passed; start the server through `hobo serve cd` / composition.
- **SSE through a proxy stalls.** Responses are `text/event-stream` with
  `cache-control: no-cache, no-transform`; disable proxy buffering for
  `/v1/cd/stream` and `/v1/cd/feed`.
- **413 on agent observations.** The control API caps bodies at 8 MiB; the
  feed itself caps observations at 1 MiB, so a 413 here means a misbehaving
  client.

A revision ID must identify a single release. Ambiguous revisions and gaps before the next release prevent forwarding a change link.

## Deployment console

Mount `operations` in `createControlApiServer` to serve the same authenticated
operations at `GET /operations` and `POST /v1/operations`. Both routes are
disabled by default. `operations.resolve(request)` must authenticate the
browser session or API caller and return `resourceCommands(host)` from
`@hobo-labs/platform-sdk/operators` bound to that verified principal,
deployment and current policy. Return undefined if authentication fails.
Do not accept a tenant or principal merely because it appears in a header.
When proxying, preserve Host and configure `operations.origin` with the
public HTTPS origin. The default origin is the local loopback listener.
Use secure, HTTP-only, same-site session cookies. Requests using cookies
require a matching Origin for every command.

The console diagnoses the deployment, shows the proposed effect, executor,
spending cap, expiry, rollback and digest, and separates approval from the
execution button. Share a proposal with the owner for review and use its
operation ID to follow progress from another session. The access panel
previews an invitation before creation. Send its ID to the named recipient,
who must sign in and explicitly accept. An owner can inspect or revoke it.

Send JSON such as `{"intent":"diagnose"}` with the authenticated API session.
The body limit is 32 KiB. Status 403 means the gateway or service denied
the request. Status 409 covers stale approvals, budgets and unsupported
actions. A completed request can still report a failed health check.
Reconcile an uncertain outcome with `inspect` before creating another plan.
See `contracts/pacts/control-operations.pact.json` for wire examples.
