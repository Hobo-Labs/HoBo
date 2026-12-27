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

The station, connection, Yard and CD routes have no login, so the server
answers only same-origin loopback requests. It sends no CORS headers. Every
request passes the shared `guardLoopbackRequests` from `@hobo/core/loopback`:
a `Host` other than `127.0.0.0/8`, `localhost` or `[::1]` on the listening
port gets 421 and a foreign `Origin` gets 403. The configured
`operations.origin` (or the CD actions `origin`) is also accepted as Host and
Origin, for a proxy that preserves Host. The server also refuses a cross-site
`Sec-Fetch-Site` and requires `application/json` on every POST, so a web page
cannot change or read the owner's local state.

The CD action routes answer every spelling of their own path, encoded or not,
and never pass one to the read service. A request carries exactly one
credential. An endpoint that throws or returns an unreadable answer is reported
as `UNAVAILABLE` without its details, and the server refuses to start with
limits or an origin it cannot hold to.

PACT: `contracts/pacts/control-api.pact.json`, replayed against the running server by
`test/control-api.pact.test.ts`.

Its tests import other workspace packages by name, never through `../` into their files.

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

An archived revision's window is bounded by fact sequence and observed time,
compared with `compareSequences` and `compareInstants` from `@hobo/core/order`.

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
OpenAPI paths and schemas into `/v1/openapi.json`. Without `cd`, read and feed routes return 404. Routes, envelopes, typed failures and the runbook:
[`packages/internal/cd/core/src/service/README.md`](../../cd/core/src/service/README.md). PACT:
`contracts/pacts/control-api-cd.pact.json`; envelope and view shapes: the
`Cd*` messages in `data-models/control_api.{proto,cue}`.

### Authenticated release commands

Mount `cdActions` separately for `POST /v1/cd/actions/{verb}`. Supply a
fixed `tenant`, a trusted `authenticate` resolver and
`endpoint: createReleaseActionEndpoint(service)` from `@hobo/cd-core/service`.
Use a resolver that verifies the operator session, audience and expiry.
Return `audience: "cd-operator"` with the verified tenant, principal and
credential kind. Resolve bearer and cookie sessions separately. Cookie
sessions require a configured canonical `origin` and a session-bound
`verifyCsrf` callback that checks the `X-CSRF-Token` header. The listener
refuses forwarded identity, feed credentials and mixed sessions. Preserve
the public host at trusted ingress and strip forwarding headers.

Use a canonical path without query parameters and send UTF-8
`application/json` up to 65,536 bytes. The defaults are 60 requests per
principal per minute on this listener and a 15-second deadline. The service
records each write under its idempotency key. After a disconnect, repeat the
identical command with that key to recover its operation ID. Inspect
`GET /v1/cd/operations/{operationId}` through an authorized read mount before
acting on any uncertain outcome.

The mounted endpoint supplies its generated CD action contract to
`/v1/openapi.json`. The source contracts are `release_actions.proto` and
`release_action_request.cue` in CD core. The TypeScript listener test
`test/cd-mount.test.ts` replays
`contracts/pacts/control-api-cd-actions.pact.json` and checks durable
recovery after a dropped response.

### Runbook

- **A CD route returns 404.** Check `cdActions` for commands and `cd` for reads
  and the delivery feed. Verify the session grants access to the subject.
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

Supply both `operations` and `projects` to show the active release, service
routes and storage, dependency failures, recent releases and redacted
request history beside the SDK observation. Both readers must resolve the
same authenticated session. Use the project links for the full history and
service request windows. The console requests `text/html` on the existing
`status` and `diagnose` commands. The server selects the project from the SDK
result and rechecks resource access, observation and project grant after
reading the inventory. Render only complete, current, same-revision project
activity. When access or evidence is missing, refresh after checking the
Yard connection. JSON callers keep their original SDK result.

The spending limit and maximum cost cover one proposed change. They do
not report accumulated charges. Plan restore fills in the recorded restore
point for review. Approval, execution and verified recovery are separate
states. Use Check progress for a running operation and refresh health after
it completes.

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

### Show owners the application

Attach an `ApplicationObserver` as `application` on the handler returned by
`operations.resolve` to show owners what is running, what failed and what to
do next. `observe()` returns an `ApplicationObservation` from
`@hobo/management/operations` for the same scope and revision as the SDK
observation. Another scope is refused with 403. A failed read, invalid data or
another revision shows as unknown.

```ts
import type { ApplicationObserver } from "@hobo/ui-control-api";

function withApplication(
  resource: ResourceCommandHost,
  application: ApplicationObserver,
) {
  return Object.assign(resourceCommands(resource), { application });
}
```

Read both observations from the same probe. The SDK condition decides which
change can be planned. When the application shows a failure that the SDK
condition does not, the page says to diagnose again before planning a change.
`observe` receives an abort signal and has ten seconds to answer, or the
observer's `timeoutMs`. After that the application shows as unknown.

Report only what a probe or the owner confirmed and leave everything else out.
The page shows missing facts as unknown and never infers a model connection
from private chats. Logs carry reason codes, never message text. Each failure
shows its owner action and a correlation ID to quote to support.

An observation is current for five minutes. After that the page asks for a
refresh and hides the link to the application. A loopback address is a link only
when the console is opened on that computer. A refresh only reads. **Plan
pause**, **Plan resume** and **Plan retry** use the same review, approval and
execution as every other change, and need the matching `pause`, `resume` and
`retry` effects on the SDK host. While a change is approved or started, the
page address keeps its operation ID, so reopening it checks progress and does
not run the change again.

A host that supports deletion attaches a `cleanup` effect with an `account`
function. The page then offers **Plan deletion**. The review lists every item
that goes and every item that stays, with who holds it, when it ends, what it
costs and what the owner can do next. A deletion that cannot be confirmed stays
pending and shows what is left. Checking again never deletes anything. Planning
another deletion removes only what is left. The install view offers the deletion too, for
what a failed install or an unfinished deletion left behind.

List the changes the host can carry out as `actions` on the handler, for example
`["retry", "pause", "resume"]`. The page then hides every other change. The list
is read after each observation, so it can change with the deployment. Leave it
out to show them all.

Give the observer a `confirm(revision)` function to let the owner record that
the application replied. The page offers **Confirm a reply** while the model is
unknown and the application is reachable. Only the resource owner can
confirm, and only the revision that runs. Return false to refuse, and
report the confirmation as `owner-confirmed` in later observations.

### Let an owner install the application

Attach an `ApplicationInstaller` as `installer` on the handler returned by
`operations.resolve`. `progress()` reads the current install and `install()`
starts it, or joins one that is running. Both return an
`ApplicationInstallation` with the steps, the terms, the possible charges and
the next action. The state is `ready`, `running`, `interrupted`, `failed` or
`installed`. The page shows the install until it is `installed`, then the
observed application. Before the first install, `observe` must still return a
fact, for example with the revision to install and an `unknown` condition. If
`progress()` fails or takes over ten seconds, the page shows the observed
application without the install.

The page sends `{"intent":"install"}` or `{"intent":"progress"}` to
`POST /v1/operations/install`. Only the resource owner can use it. The command
carries no project, price or option, so the host decides what is installed. A
repeated `install()` must not start a second deployment.

A link from another site can open `/operations?app=<name>`. That page is empty
until the owner signs in, and every other request from another site is refused.
The page remembers the name and says so when it manages another application.

### Sign in a local owner

A host without its own sign-in can add `redeem(code)` to the `operations` mount.
Print a link to `/operations/sign-in#<code>` where only the owner can read it.
`redeem` returns a new session value for a valid code and undefined otherwise.
Accept each code once and expire it. A code has 43 to 128 letters, digits,
hyphens or underscores, such as 32 random bytes in base64url. The page keeps
the session in the browser’s storage for that address and port and sends it as
the `x-hobo-operations-session` header. Read it in `operations.resolve` with
`operationSession(request)` and compare it with the value you issued. No cookie
is set, because browsers send cookies to every port on an address and the
deployed application often shares it.

`/operations` then serves its empty page to anyone who can reach the server.
Every observation and change still needs the session.

### Hand over the sign-in value once

Attach an `ApplicationAccess` as `access` on the handler returned by
`operations.resolve` when the application has its own sign-in form and the host
can read the value that form asks for. The page then shows **Get sign-in
value** beside the link that opens the application. It never signs in for the
owner and never puts the value in a link.

- `available()` says whether this deployment has such a value.
- `offer()` returns a new handoff ID, the application's exact origin and how
  long the handoff is valid, without the value. The origin has no path and must
  be HTTPS or `http://127.0.0.1`. A new offer ends the previous one.
- `redeem(handoffId)` returns the value once, for the origin that was offered.
- Either one returns `application_closed`, `handoff_spent` or
  `store_unavailable` when it refuses. Do not say why a handoff is spent.

| Body | Reply |
| --- | --- |
| `{"intent":"offer"}` | `{"status":"offered","handoffId":"…","origin":"…","validForMs":…}` |
| `{"intent":"redeem","handoffId":"…"}` | `{"status":"revealed","origin":"…","value":"…"}`, then 409 |

Only the resource owner can use `POST /v1/operations/access`. A request without
the session, from another origin or by another user gets 403 before `access`
is called. Access is checked again before the value is sent. The page keeps the value in the open document only. It clears the
value after one minute, on a refresh and when the owner leaves the page. A copy
in the clipboard is the owner's to clear.

### Restart, alert and report

**Plan restart** needs a `restart` effect on the SDK host. A restart runs once
and is refused for five minutes after the previous one started. If the host
does not answer afterwards, the result is unknown and the button becomes
**Check again**, which only reads. Only the executor named in the plan can
check it.

Add `history(signal)` to the `ApplicationObserver` to show alerts. Return the
earlier observations of the same deployment, back to the start of each active
alert. The page folds them with the latest one into at most one alert each for
disk, reachability and backup. A failed read says that alert history is
unavailable and never clears an alert. Nothing is sent to anyone.

Set `backup` to `failed` or `completed` from the last backup attempt, and to
`verified` only when a restore of that backup was checked. A failed backup
raises one alert, and the next completed one clears it. Without a value the page
shows the backup as unknown and raises no backup alert. Add a guide that says
how to back up.

Add `support` with the deployment's `scope` and `reports`, one `SupportReports`
from `@hobo/management/operations`, to let
the owner preview, download and erase a redacted report. Keep the same instance
for every request, because reports live in its memory, and give it the clock of
the observer. A preview is refused while alert history is unavailable. The page and
`POST /v1/operations/report` offer them only to a session whose SDK `audit`
succeeds, which is the owner. If `audit` is unavailable, the page still shows the
status without offering a report. Access is checked again before each reply.
Reading and erasing a report never contact the deployment, so both work while its
host is unreachable.

| Body | Reply |
| --- | --- |
| `{"intent":"preview"}` | `{"status":"reported","report":{…}}` |
| `{"intent":"read","reportId":"…"}` | The same report, or 404 once it is erased |
| `{"intent":"cancel","reportId":"…"}` | `{"status":"erased"}` |

### Bind the application stack

Attach the Platform SDK host inside the authenticated operations resolver.
Resolve the resource and stack for the same principal on every request.
The SDK host must enforce action-specific grants and check approvals
against the supplied digest. Keep DNS authority, owner key references,
private session bindings and storage handles on the server.

```ts
import {
  type ApplicationStackHost,
  type ResourceCommandHost,
  resourceCommands,
} from "@hobo-labs/platform-sdk/operators";

function forSession(resource: ResourceCommandHost, stack: ApplicationStackHost) {
  return Object.assign(resourceCommands(resource), { stack });
}
```

In the authenticated `/operations` page, refresh the resource and select
**Review services** under **Data and domain**. Check the service revision,
retained volumes, backup goals, DNS target and fallback. Expand **Deployment
and plan identifiers** to compare the digest. **Set up services** asks for
confirmation before applying that exact plan. Wait for **Verified HTTPS**
and the recovery result before routing users to the app.

Use **Check scheduled backup** to run a due backup or verify the latest
snapshot. The owner must also schedule this operation on the host.
**Test restore** checks a separate copy and leaves the active data intact.
Refresh the resource after a change to discard earlier approvals.

A successful HTML observation advertises an attached host through
`x-hobo-application-stack: available`. Send `{"intent":"status"}` as JSON
to `POST /v1/operations/stack`. The observed tenant, project, environment
and public service must match the plan. The observed revision must match
the generation and the observation must be less than five minutes old.
The server rechecks access and evidence during the operation.

Display the review and ask the operator to confirm each action. Send only
`intent` (`apply`, `backup` or `drill`), the exact `digest` from the review
and `confirm` set to `true`. Check the returned `active` state and
`receipt` for verified DNS, certificate and publication details. The
`recovery` field reports the measured restore time and backup age.
The backup command runs the approved schedule when due. A drill validates
the latest sealed point in isolation. A missing stack returns 404.
Refresh the review after a 409 or an uncertain outcome before retrying.

## Hosted console

`createControlApiServer({ hoboHome, console })` serves the tenant console under `/console` at `console.origin`. The origin must use HTTPS. `http://localhost:<port>` is accepted for local work. Such a server answers for the console and nothing else. It has no Station, connection, Yard, project, operations or CD routes on any address, because those trust every local caller.

| Field | Purpose |
| --- | --- |
| `signIn.providers` | Browser sign-in providers, each with its own `id` of lowercase letters, digits and hyphens. The fleet sign-in providers already have this shape. Register `<origin>/console/sign-in/callback` with each one. |
| `signIn.directory` | Names the tenants of a signed-in person, for example the fleet principal directory. It is asked again on every request, so a person removed from it loses access at once. A directory that decides from the provider's claims, such as a GitHub organization, sees the claims from the sign-in until the session ends. |
| `pages` | The pages of the console. |
| `report` | Receives unexpected errors. The reader sees a general message only. |

A session lasts at most 12 hours and ends after 30 idle minutes. Sessions stay in the server's memory, so a restart signs everyone out and several replicas need sticky routing. The browser holds a random `__Host-` cookie that scripts cannot read. A person with several tenants chooses one in the header.

### Add a page

Write a module that returns `ConsolePage` records and pass them in `pages`:

```ts
import { type ConsolePage, ConsoleRefusal, markup } from "@hobo/ui-control-api";

export const notePages = (notes: NoteReader): ConsolePage[] => [
	{
		path: "/console/notes",
		navigation: "Notes",
		async get({ session, query }) {
			const found = await notes.list(session, query.get("text") ?? "");
			return {
				title: "Notes",
				body: markup`<ul class="list">${found.map(({ text }) => markup`<li>${text}</li>`)}</ul>`,
			};
		},
	},
];
```

- `session` holds the verified tenant and principal. Never take either from the address or a form.
- `markup` escapes every value that is not itself `markup`. Pages have no scripts and use the shared styles, so a page works by keyboard and on narrow screens when it uses plain links, forms, headings and labels.
- The shell hides the "Updated" time of a widget. The server draws the page and does not know the reader's time zone.
- `path` may contain parameters, such as `/console/organizations/:organization`. Read them with `param("organization")`. A value has at most 200 characters. A fixed path wins over a parameter.
- `tenant` reserves a page for the people of one tenant. For everybody else the page is not in the navigation and answers "not found".
- A page changes data only in `post`, which returns the address to show next, or a view for something that is shown once and must not be in an address. Build its form with `form(action, fields)`, which adds the token that `post` requires. When a person submits the same form twice, for example with a double click, `post` runs once and both requests get its answer. The console keeps the last answer of each session in memory for this. A refused form can be sent again.
- A form may hold 32 KiB. Set `maxFormBytes` on a page that needs more.
- Throw `ConsoleRefusal(status, message, back)` to refuse a request with a message for the reader. Use 404 for anything that belongs to another tenant.
- List a test that opens a browser under this package in `CHROMIUM_TEST_FILES` in `scripts/ci/dependent-tests.mts`. CI gives a browser only to the tests named there.

### Organization pages

`organizationPages(open)` from `@hobo/ui-control-api/console-pages` returns the pages that show and manage organizations, their workspaces and the projects in each workspace. `open(session)` must return the organizations of that session's tenant and person:

```ts
import { randomUUID } from "node:crypto";
import { openOrganizations } from "@hobo/control-plane/organizations";
import { organizationPages } from "@hobo/ui-control-api/console-pages";

const pages = organizationPages((member) =>
	openOrganizations({
		store,
		member,
		newId: randomUUID,
		mayAssignProject: (project) => ownsProject(member, project),
	}),
);
```

`ownsProject` is the host's check that this person owns the project. Always bind it to the session, because the pages accept any project ID that it allows.

The pages also cover members, at `/console/organizations/:organization/members`. An owner changes roles, removes members and creates invitation codes. HoBo contacts nobody: the code is shown once, and the owner gives it to one person, who enters it at `/console/organizations/join`. That person must already have a place in the tenant through `signIn.directory`, because an invitation gives access to an organization and never to the console itself. Removing a member asks for confirmation, and the only owner has neither control. Every change applies to the member's next request and is recorded in the organization journal, as described in [`@hobo/control-plane`](../../core/control-plane/README.md#organizations-and-workspaces).

An owner sees every action, an operator manages workspaces and projects, and a viewer only reads. A person who is not a member gets the same "not found" answer as for an organization that does not exist.

### Project pages

`projectPages({ organizations, projects })` from `@hobo/ui-control-api/console-pages` returns the pages that create, rename, configure, archive, restore and delete projects. Both functions take the session, and must return what that session's tenant and person may use:

```ts
import { openProjectHost } from "@hobo/control-plane/projects";
import { projectPages } from "@hobo/ui-control-api/console-pages";

const host = openProjectHost({ store, newId: randomUUID, deployments, report });
const pages = projectPages({
	organizations: openMemberOrganizations,
	projects: (session) => host.as(session),
});
```

Owners and operators change settings and archive projects. Only an owner can delete one, and only the account that holds the deployment. Archiving hides a project and does not stop its deployment.

The deletion page lists the recorded resources, asks for a recovery statement for each one that holds data, and asks for the project ID. If the resources change before the owner confirms, nothing is deleted and the owner reviews them again. The settings form refuses in the same way when somebody else changed the settings first. The project's page then shows one of four states: deleting, stopped midway, failed with its reason and what remains, or deleted with what was destroyed. Reload the page to see a change. Await `host.idle()` before you close the store.

### Admin pages

`adminPages(options)` returns the pages on which the operator of the control plane looks after all tenants. They are read-only.

```ts
import { openTenantEstate } from "@hobo/control-plane/tenant-estate";
import { adminPages } from "@hobo/ui-control-api/console-pages";

const operatorTenant = "yard-operators";
const pages = adminPages({
	operatorTenant,
	estate: openTenantEstate({ journal, store, keys, operatorTenant, report }),
	usage: (tenant) => quotas.readUsage(tenant),
	report,
});
```

A person is an operator when `signIn.directory` places them in `operatorTenant` and they have chosen that tenant. **Everybody in that tenant can see every tenant**, so use a tenant that holds operators and nobody else. No role inside an organization grants this access, not even that of an owner. The directory is asked again on every request.

| Page | Shows |
| --- | --- |
| `/console/admin` | Counts of tenants and of deployments that have not ended, a search, and every tenant with the ones that need a look first. |
| `/console/admin/tenant?id=<tenant>` | Whether the tenant is open, its deployments and releases, its limits, and how many organizations, workspaces, projects and members it has. |

The pages say what the records support. Without a first reading they show no figures. An old reading carries a warning and its time. For stale or incomplete readings, searches cover only the available records, the total tenant count is withheld, and a request for an unlisted tenant returns 503 until the records can be checked. A deployment that cannot be read is "Unknown". While closures and erasures cannot be read, the deployments and organizations of every tenant are unknown, and the page shows no counts for them. A tenant known only from its closure or erasure can then be missing, so the overview says that its list may be incomplete and does not count the tenants. "Recorded as planned" repeats the journal and is not a health check. `usage` is optional and has 10 seconds to answer. `report` receives its failures. The page tells apart limits that this control plane does not report, that nobody set, and that could not be read.

### Audit page

`auditPages(open)` from `@hobo/ui-control-api/console-pages` returns the page at `/console/audit`, where an owner finds who did what, when and to which resource. `open(session)` returns the organizations of that session's tenant and person, and the audit trail over them:

```ts
import { openAuditTrail } from "@hobo/control-plane/audit";
import { auditPages } from "@hobo/ui-control-api/console-pages";

const pages = auditPages((member) => {
	const organizations = openOrganizations({ ...options, store, member });
	const { tenant } = member;
	const trail = openAuditTrail({
		tenant,
		organizations,
		journal: store,
		deployments,
	});
	return { organizations, trail };
});
```

`store` holds the organizations and `deployments` the deployment events. The trail shows everything that `deployments` returns for a project of the organization. If a deployment can pass to somebody outside it, the host must leave out what happened while an outsider held it. The search is in the address, so a reader can bookmark or share it. Times are in UTC. A person who owns no organization sees only that explanation. An operator or viewer who asks for an organization is refused, and an organization of another tenant is "not found". The "Audit trail" section of the `@hobo/control-plane` README says which events it holds and what it redacts.

### Deployment pages

`deploymentPages({ open, history })` from `@hobo/ui-control-api/console-pages` returns the pages that show a tenant's deployments. `open(session)` returns the same organizations as above. `history(project, organization)` reads the recorded events of one deployment, oldest first. `organization` is the one that lists the project:

```ts
import { collectStream, deploymentStreamId } from "@hobo/control-plane";
import { deploymentPages } from "@hobo/ui-control-api/console-pages";

const pages = deploymentPages({
	open,
	async *history(project, { members }) {
		const events = await collectStream(store, deploymentStreamId(project));
		if (members.some((member) => holds(events, member))) yield* events;
	},
});
```

A project stays in its workspace after its deployment passes to someone else. `holds` is the host's own rule for who holds a deployment. When it refuses, yield nothing and the page says "Missing". Check the same events that you yield, so that a hand-over between two reads cannot show the new holder's record.

- `/console/deployments` lists each project in the person's organizations with its status and the time of its last recorded change.
- `/console/deployments/:project` shows the status, the topology and how the recorded resources compare with the plan. The values come from `deploymentViewProjection`, `topologyViewProjection` and `computeDrift` in `@hobo/control-plane`.

A person sees a deployment only when its project is in one of their organizations and every event in its record belongs to their tenant. Any other project gets the "not found" answer.

The pages mark evidence that a reader should not rely on:

| Mark | Meaning |
| --- | --- |
| Missing | No deployment is recorded for the project in this organization, or nothing is recorded for a planned resource. |
| Stale | Work was unfinished when the last change was recorded, over 30 minutes ago. |
| Failed | A resource failed. The page shows the recorded reason. |
| (planned) | The newest plan places a resource there, but nothing is recorded as provisioned there. |
| Outcome unknown | HoBo could not confirm whether a provider change took effect. |
| Unavailable | The record could not be read. The optional `report` callback receives the error. |

The pages show what HoBo recorded. They do not measure live health.

### Topology list

`stageList` and `stageCss` from `@hobo/ui-control-api/stages` draw a graph as an ordered list. Each stage links to the stages it depends on and has a table of its placements. `stageList` returns `undefined` when two stages have the same name. The styles read `--ink`, `--paper`, `--mute` and `--spark` from the page.

### Capability pages

`capabilityPages(open)` from `@hobo/ui-control-api/console-pages` returns the pages where an organization requests, approves and refuses providers. `open(session)` must return the organizations and the capability reviews of that session's tenant and person:

```ts
import { openCapabilityReviews } from "@hobo/control-plane/capability-review";
import { capabilityPages } from "@hobo/ui-control-api/console-pages";

const pages = capabilityPages((member) => {
	const organizations = organizationsOf(member);
	return {
		organizations,
		reviews: openCapabilityReviews({ store, member, organizations, builtIn, installed }),
	};
});
```

`organizationsOf` is the host's `openOrganizations` call from "Organization pages". `builtIn` lists the provider IDs that come with HoBo, which a manifest cannot replace. `installed` reads the providers that were added to HoBo.

- An owner or operator pastes a provider manifest to request a review. The page shows what approval allows, what changed since the approved version, the manifest digest and the vendor terms. A manifest in which two mappings use the same port is refused, because HoBo would ignore one of them.
- A provider that was added to HoBo and has no approval for its installed version is listed with a button that requests a review, so nobody needs its manifest.
- Only an owner decides, and never on their own request. Every decision needs a reason. If a newer version arrives while the owner reads, the approval is refused and nothing changes.
- An approved version stays approved while a newer one waits, until an owner withdraws it.
- A viewer is refused. A person of another tenant gets the same "not found" answer as for an organization that does not exist.

The pages say that plans and deployments follow these decisions. That is true where planning uses `openCatalogAuthority` from `@hobo/control-plane/catalogs` with the same store.

### Marketplace pages

`marketplacePages(open)` from `@hobo/ui-control-api/console-pages` returns the pages that list, search and show marketplace entries. `open(session)` must return the marketplace as that person may see it, so build its viewer from the session and that person's own organizations:

```ts
import { openCatalogs } from "@hobo/control-plane/catalogs";
import { httpListingSource, openMarketplace } from "@hobo/registry/marketplace";
import { marketplacePages } from "@hobo/ui-control-api/console-pages";

const listings = httpListingSource("https://registry.example");
const pages = marketplacePages(async (member) =>
	openMarketplace({
		listings,
		trust,
		now: Date.now,
		report: (problem) => log.warn(problem),
		viewer: {
			tenant: member.tenant,
			organizations: (await organizationsOf(member).list()).map(({ id }) => id),
		},
	}),
	{
		open: (member) => ({
			organizations: organizationsOf(member),
			catalogs: openCatalogs({ store, member, registry }),
		}),
		report: (error) => log.warn(error),
	},
);
```

`trust` is the operator's record of publishers, builders and reviewers, described in the [`@hobo/registry` README](../../core/registry/README.md#marketplace). `organizationsOf` opens that person's organizations as above.

Each entry shows its publisher, its version, and whether its publisher identity, build provenance, conformance and security review are verified, expired, failed or missing. A refused entry shows the reason and none of its contents. A private entry gives everyone outside its organization the same "not found" answer as an entry that does not exist. When the registry cannot be read, the reader is asked to try again and `report` receives the cause. The pages read the registry on every request and only show entries. They cannot install, buy or pay for anything.

The second argument adds a "Your organizations" section to each entry that is not refused. Pass the same `registry` as to the catalog pages below. Catalogs decide on providers and have no record of a marketplace entry, so the section says that the organizations have not decided on the entry itself. It then gives each of the reader's organizations with its decision on the provider that the entry names, and the reason, from the rule that planning applies. When two organizations visible to the reader share a name, the page includes their IDs to distinguish their decisions. If `registry` does not offer the provider and the organization has no private one with that ID, the page says that it cannot tell. A decision that cannot be read is shown as such, never as allowed, and `report` receives the cause. Without the second argument the section is left out.

### Catalog pages

`catalogPages(open)` from `@hobo/ui-control-api/console-pages` returns the pages where an organization chooses the providers that its projects may use and keeps private providers and apps of its own. `open(session)` must return the organizations and catalogs of that session's tenant and person:

```ts
import { openCatalogs } from "@hobo/control-plane/catalogs";
import { catalogPages } from "@hobo/ui-control-api/console-pages";

const pages = catalogPages((member) => ({
	organizations: organizationsOf(member),
	catalogs: openCatalogs({ store, member, registry }),
}));
```

`organizationsOf` opens the organizations as for the organization pages. `registry` must hold the providers that deployments plan with. The pages only record decisions. Pass `openCatalogAuthority({ store })` to the gateway that plans, or the decisions have no effect.

The private provider proposal form accepts up to 192 KiB so a browser can send a 20,000-character YAML manifest after URL encoding. Other forms keep their own limits.

The same form takes an app listing in the [contributed app format](../../manifest/contribution/README.md). A refused listing is answered with the field to fix. An app always shows "Not verified by HoBo", also after an owner allows it. Its page then shows the command that installs it. The command that removes it is always there, also after an owner refuses the app. The pages never run either. A decision on an app tells members what the owner decided. It doesn't stop anyone from running the commands.

An owner decides on providers, an operator can only propose a private one, and a viewer only reads. Everyone else gets "not found". A decision on a private provider applies to the content that the page showed. If the content changed since then, the page refuses it and asks for a new review.
