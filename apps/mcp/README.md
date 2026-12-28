# @hobo/mcp

The MCP server that exposes HoBo's control surface to agents (S3-01/S3-02). It
maps each command tool to a canonical CLI verb over the **same** `@hobo/commands` dispatch
path — there is no second implementation of plan/up/down — and gates each call
by the caller's SVID scope (deny-by-default), with inert tool output.

- `core/tool-surface.ts` — derives the tool list from `CANONICAL_VERBS`
  (NFR-004 parity). Each tool name, CLI verb and capability must agree.
  A mismatch fails `assertToolSurfaceParity`, removes the tool from the
  public and authorized lists, and produces an audited denial before CLI dispatch.
  The generated CUE parser checks the declaration, which must state its
  capability port and verb. The server looks up
  its complete binding in the command registry and dispatches the parsed snapshot.
  Duplicate names and unreadable schemas are excluded from listing and dispatch.
  Use `authorizeTool()` to apply the same rate limit and authorization without dispatch.
  It returns a refusal on denial or throttling and `undefined` on success.
- `src/server.ts` — `listTools()` / `callTool(name, input, auth)` dispatching
  through an injected `HoboCli` (wired to a `YardRuntime`).
  A tool call must answer, so `serve` and `dev --serve` are refused with
  `HOBO_MCP_LONG_RUNNING` and an audited denial; run them in a terminal.
  Their `--help` still runs.
- `core/auth.ts` — checks SVID scope through `@hobo/identity-core` and records
  `mcp.ToolCallDecided` decisions. A monitoring grant can further restrict
  which tools, actions and targets the caller may use. Tool output is
  untrusted text and cannot grant access (ADR-0023).
- `core/rate-limit.ts` — limits calls per tenant and principal when configured.
  A token bucket controls the rate. A policy can also cap calls in a fixed
  window. Both checks run before authorization and dispatch.
  The clock value is an argument, so the same calls at the same
  times give the same decisions. Throttles and decisions both carry the
  credential-audit retention and are never compacted.
- `src/secret-capture/` — the secret-capture MCP App (below).

The `@hobo-labs/mcp` distribution runs `hobo-mcp`. [Startup](cli/launch.ts)
uses the [CLI launcher](../cli/src/bin/hobo-mcp.ts) to load the CLI commands
after the handshake. The [source entry](src/launch.ts) exposes the same launcher
before a build. Started from a source checkout, it first runs the
locked install when `node_modules/.pnpm/lock.yaml` differs from
`pnpm-lock.yaml`. A host starts it without a TTY, so the install passes
`--config.confirmModulesPurge=false` and never waits for an answer. Set
`HOBO_MCP_HANDSHAKE=opensesame` in the server's environment to have the
launcher take provider credentials from OpenSesame
(`HOBO_MCP_HANDSHAKE` and `OPENSESAME_CREDENTIALS` in `src/handshake.ts` are
the name and the value; import them from `@hobo/mcp/handshake` instead of
spelling either one).

## Inspect a failed deployment and request review

The derived `cd` tool accepts `camp` and `args`. Configure the `cd` host with
the CLI release argument parser, a current authorized evidence lookup and
the CD action endpoint. Along with the SVID tool grant, require
`cdAgentCapability(app, camp, "inspect-source")` or
`cdAgentCapability(app, camp, "propose")` for the specific request.
The release path refuses working directories and CLI fallback. A direct
owner can still enter the existing `cd up --hand-off` flow on an unbound
server. The owner CLI can supply its staged deployment validator for
this hand-off. Extra arguments require a complete, validated selection.
Delegated and release-bound sessions cannot invoke setup.

Use `inspect-source` to check a failed revision, its observed metric,
evidence timestamps and a compatible predecessor. Compare the plan digest,
target and expected version before using `propose`. The result identifies
the independent approver role and the read command for the plan. A proposal
does not execute the remedy. Reuse the key and arguments after a disconnect.
A stale plan requires a new inspection and decision.

On a host with preview support, send `propose --preview` with the app,
subject, target ID, expected version and reason under the same scoped grant.
Omit `--reviewed` and `--idempotency-key`. The dedicated preview handler
returns the inspected plan, target and `preview.idempotencyKey`. Verify the
evidence before requesting review with that key under the same identity.
A host without preview support refuses the request without dispatching it.
`REVOKED` means that the CD host checked and the authority is gone.
`AUTHORITY_UNAVAILABLE` and `CANCELLED` mean that the check did not finish: read
the release, then request the review again with a new reason. No refusal permits
the action.

Use the full `yard/environment` Camp identifier for a registered Yard.
The CD service validates requests with its generated release action
contract. `test/cd-release-capabilities.test.ts` replays
`contracts/pacts/mcp-cd-review.pact.json` against the MCP server with
an injected parser and action transport.

## Read a promotion graph

Call the `cd` tool with `args: ["pipeline", "graph", "<pipeline>"]` to read
how builds move through one pipeline. An optional trailing `--json` is
accepted. The result lists each node with its sources, upstream nodes,
available builds, automatic promotion holds and Camps with their current
build and Set. A node targeted by a Placement also lists the Camps the
latest decision selected and the Camps that qualified. Each node's `delivery`
lists soaking builds with the time left, lineage exemptions apart from
promotions awaiting approval, promotions moving and recently finished with
their reasons, and verification runs. `proposals` lists the actions that wait
for a person, including a `canary-trial` that this server cannot request.

The caller needs the `cd` tool grant and
`cdPipelineGraphCapability(pipeline)`. That grant covers every Camp in the
named pipeline, and an app and Camp grant does not include it. Grant
`CD_ALL_PIPELINE_GRAPHS` only to an operator who may read every pipeline.
The read refuses `camp`, `cwd` and other arguments, and no other `pipeline`
subcommand is available.

Supply the data with
`createHoboMcpServer({cli, cdPipelineGraph})`. The reader receives the
verified tenant, principal and pipeline and must return a graph only from
that tenant's journal. The server parses the result with the parser
generated from `data-models/pipeline_graph.cue` and refuses undeclared
fields and any hold or build of another pipeline or node. An unknown pipeline
returns `NOT_FOUND`. A graph over 1 MiB returns `RESULT_TOO_LARGE`; read it
with `hobo cd pipeline graph`. A server without a reader denies the call.
`test/cd-pipeline-graph.test.ts` replays the graph interactions of the same
pact.

## Request a delivery action

Call the `cd` tool with one of these argument lists. Each takes an optional
trailing `--json`. `promote origin`, `verify rerun` and `rollback` also take
`--idempotency-key <key>`.

| `args` | Verb |
| --- | --- |
| `promote origin <source> --pipeline <name> --node <name>` | `promote-origin` |
| `reject <promotion-id\|proposal-id> --reason <text>` | `reject` |
| `abort <promotion-id> --reason <text>` | `abort` |
| `verify rerun <verification-id> --reason <text>` | `retry-verification` |
| `rollback --camp <camp> --reason <text> [--to <set-id>]` | `rollback` |

An agent's request is recorded as a proposal and changes nothing until a person
with the grant runs `hobo cd approve <proposal-id>`. The result is `PROPOSED`
with that ID. It is `APPLIED` only when the CD policy grants the agent the
action itself. There is no approve action over MCP. The same request sent twice
returns the same proposal.

The caller needs the `cd` tool grant and `cdDeliveryCapability(app, verb)`.
`cdEveryDeliveryCapability(verb)` covers every app. An unknown ID and an ID of
an app outside the grant both return `NOT_FOUND`.

Supply the host with `createHoboMcpServer({cli, cdDelivery})`. It receives the
verified tenant, principal and typed request, and must check `admitsApp(app)`
for the app the action belongs to before it records anything. Requests and
receipts are parsed with the parsers generated from
`data-models/delivery_request.cue`.

## Scoped monitoring

Observation tools such as `monitoring-health` answer with an
`ObservationPage` defined in `data-models/observation_page.cue`. Clients parse
it with `parseObservationPage` from `@hobo/mcp/observations`, the parser
generated from that CUE.


Pass a verified `AuthContext` to `restrictMonitoring` with an absolute project
directory, one approved Camp, a profile and an `isCurrent` callback. Check the
active session, policy version and resource ownership in that callback.
The caller cannot supply those values. Discovery uses `listTools(auth)`.
The argument-free `listTools()` retains command parity for catalog clients.

CI readers and publishers can inspect connection status. Delivery advisors
and governance observers can inspect a deployment. SRE can also inspect
counts from deployment logs. Each call requires the corresponding SVID tool
grant. The monitoring adapter excludes raw output and rechecks access after
the read. A publisher needs a separate authorized channel for writes.

An observer granted `tool:governance-audit` can inspect decisions for its
current grant. This in-memory view ends with the grant. Configure the
server audit sink separately for durable records. The server stores independent
snapshots of authorization decisions and throttles. Sinks and callers of
`getAuditEvents()` and `getRateLimitEvents()` receive copies, including the
actor and delegation chain. Keep exported records in trusted storage and
verify projected decisions against their SHA-256 evidence digests.

The grant view includes command and observation decisions. Reading
`governance-audit` writes a decision to the server audit export only, so
paging through the view cannot extend it. Match each projected digest to
the SHA-256 of the corresponding JSON-serialized event before transforming
or forwarding the export.

### Switch or roll back a monitoring profile

1. Save the current profile definition and check that the trusted audit
   sink receives decisions. Record the support contact for the tenant.
   Obtain monitoring approval separately from any proposal or write grant.
2. Invalidate the old grant through `isCurrent` before issuing a new version.
   Check discovery and attempt a read with the old grant. Expect no tools
   and `MCP_SCOPE_DENIED`. A delivery advisor cannot read governance data.
3. To roll back, issue the previous profile with a fresh version. Start a
   new read without a cursor. Expect an empty grant audit and
   `MCP_CURSOR_INVALID` for a cursor from the old grant. Verify the trusted
   export still contains the pre-switch decisions.
4. If access survives revocation or evidence is missing, disable the
   observer. Send the tenant's governance release owner the grant version,
   incident time and evidence references through the approved support
   channel. Keep credentials and raw audit records out of support tickets.

Inject other read models
using `createHoboMcpServer({cli, projections})`. A projection must enforce
tenant, subject, workspace and Camp in its query before pagination. It must
honor the abort signal and return strictly increasing, immutable sequence
numbers after the exclusive cursor, a SHA-256 evidence digest, a state and
an observation timestamp. Sequence numbers must be safe integers; the server
compares them as sequences against the cursor and refuses any other value.
Expose only read-only, side-effect-free projections.
An absent projection is hidden. The domain catalog is separate from CLI verbs.

Pass no arguments initially and then one returned cursor in `args`.
Pages contain at most 25 `ObservationRow` rows and indicate completeness. Cursors expire
after 60 seconds and are bound to this server, grant and source. Restart a
query after expiry or a server restart. Each query has three seconds.
Within a tenant, each budget limits both the verified subject and the acting
principal to ten reads each, with one read restored per second. Switching
principals shares the same subject budget across all observation tools.
If either budget is empty, the server returns `MCP_RATE_LIMITED` without
charging the other budget.

By default each server has its own budget. If the host creates a server per
grant, call `createObservationBudget()` once at host startup. Pass the result
as `observationBudget` to every `createHoboMcpServer` call, including after
grant rotation. Use the same clock for all participating servers. This shares
only the in-process limits. Cursors and audit windows stay private to each
server. Use a gateway limit for deployments with multiple processes.

`pnpm --filter @hobo/mcp bench:gateway-load` replays seeded load against these
limits. See [size agent capacity](../../docs/ci/agent-capacity.md#mcp-gateway-runs).

Disable a profile by revoking its session or version. A revoked grant cannot
release an in-flight result. Do not fall back to the local operator.

Use `startGovernanceObserver` for a scheduled snapshot. Pass a restricted
`governance-observer` grant as `auth`, the scoped readers as `host`, the host
`cli`, a shared `observationBudget`, a durable `auditSink` and a millisecond
clock as `now`. Provide the accountable support contact as `owner`. Supply
`schedule` to register the async tick and return its unregister function.
Send proposals through `proposeOnce` to the approval inbox. The caller gets
a stop function, with no access to the private server through that function.

If no reader is authorized, startup fails before scheduling. Revocation
during a scan suppresses the pending result. A later tick reports lost
access. Stop the schedule, revoke the old version and start a new snapshot
with a verified grant. Keep the same budget and audit sink across versions.
For a host that already owns a scoped server, use `scheduleGovernanceObserver` directly.

Each tick reads one page per visible source in rotation, up to ten pages.
A budget error means the scan is incomplete. Schedule the next tick in
10–30 seconds to replenish the read allowance and resume pending pages.
After an expired cursor the affected source restarts on the following tick.
Keep the proposal sink idempotent by proposal ID across ticks and restarts.
The proposal ID follows the occurrence the host names, so a new grant version,
a later snapshot or a restart gives the same finding the same ID. Its evidence
digest still changes with each snapshot, so keep the first proposal recorded
for an ID and do not compare payloads.
Alert the assigned owner on persistent incomplete scans or unavailable
projections. Stop the schedule and revoke the grant to roll back observation.
Proposals confer no permission to change resources.

### Bind governance reads

Create one server per verified observer grant. Pass the same restricted
auth object to `createGovernanceProjections(auth, host)` and to tool calls.
Supply the returned map as `projections`. The host selects the authorized
tenant, principal, Camp, workspace and resource before it binds any reader.
Give each immutable snapshot a new grant version and an observation time in
milliseconds. Revoke the old grant when access or the snapshot changes.
Omit unsupported readers. Each reader accepts an abort signal and must stop
on cancellation. Index the authorized records first. The adapter rejects
lists above 250 entries and changes during pagination.

- Bind `policy` to the effective pack including baseline rules. Bind
  `evaluate` to `evaluatePolicyPack({request, pack})` with a fixed trusted
  request and pure rules. Discard the event. Missing packs fail closed.
  Each active rule has a digest. Resolve it in the authorized host.
- Use `decisions` for scoped authorization history and `approvals` for
  requests with their current status and original request time. Only denied
  decisions and pending requests appear. Inspect the original record in the
  host by digest for reasons. Tool responses omit free text and identities.
- Use `health` for release health as in `hobo cd releases show`. Use `drift`
  for the observed resource differences in `hobo cd camp show`. Use
  `compliance` for the latest active posture state and findings in
  `hobo cd compliance show`. Amount counts resources or total findings.
  Return undefined for missing observations.
- Name each `health`, `drift`, `compliance` and `measures` record with an
  `occurrence` that stays the same while the condition lasts and changes when
  it returns after clearing. Combine what is affected, such as the release or
  the differing resources, with the time it started, so two findings never
  share one and a changed condition is proposed again. An approval uses
  its request ID, and is proposed after 12 hours, half of HoBo CD's approval
  window. A record with a missing or blank ID is refused. Rows carry
  only a digest, as `findingRef`.
- Use `measures` from an isolated budget for the authorized workload.
  Shared process totals can include other tenants. Unknown cost stays unknown.

The TypeScript host stays in process. The catalog tests exercise the consumer
through the existing CUE observation page. No Protobuf messages change.

### Clients that read governance state

`hobo-mcp --govern <owner>` shows one Camp of the CD journal to MCP clients.
This table shows which other clients read the same state, and the code that a
client answers with when it does not.

| Client | Drift | Health | Violations | Approvals | Budget | Camp IDs with `/` |
| --- | --- | --- | --- | --- | --- | --- |
| MCP: `hobo-mcp --govern` | yes | yes | yes | yes | refuses: `MCP_SCOPE_DENIED` | yes |
| API: `hobo serve cd` | yes | yes | yes | yes | refuses: `route-unknown` | refuses: `query-invalid` |
| API: hosted CD mount, default | refuses: `cd-operator-read-denied` | refuses: `cd-operator-read-denied` | refuses: `cd-operator-read-denied` | refuses: `cd-operator-read-denied` | refuses: `route-unknown` | refuses: `cd-operator-read-denied` |
| SDK: `releaseOperator().governance()` | yes | yes | yes | yes | refuses: `unsupported` | refuses: `query-invalid` |
| CLI: `hobo cd` | yes | yes | yes | yes | refuses: `HOBO_CD_USAGE` | yes |
| Dashboard, operator reads allowed | refuses: `400` | refuses: `400` | refuses: `400` | refuses: `400` | refuses: `400` | refuses: `400` |
| Dashboard, default | refuses: `cd-operator-read-denied` | refuses: `cd-operator-read-denied` | refuses: `cd-operator-read-denied` | refuses: `cd-operator-read-denied` | refuses: `cd-operator-read-denied` | refuses: `cd-operator-read-denied` |

- Only the MCP server records proposals. `hobo cd camp show <camp>` lists them.
- `hobo-mcp --govern` has no reader for policies, denials or the budget. An MCP
  client gets `MCP_SCOPE_DENIED` for each of them.
- Topology files declare Camps as `<yard>/<camp>`, and the CD read API refuses
  an ID with `/`. Read such a Camp over MCP or with the CLI.
- The SDK row reads `hobo serve cd`. Against the hosted mount's default it
  returns `INVALID_RESPONSE`.
- The CLI reads approvals with `hobo cd status --camp <camp>` and violations
  with `hobo cd compliance show <camp>`.
- For a promotion to several Camps, MCP reports whether this Camp waits. The
  other clients report the promotion's least advanced Camp.
- `hobo cd status` lists the newest 20 promotions and the API the newest 100.
  Raise `--limit` or `limit` so that an older approval is not left out.

### Delegation and private approval

Monitoring snapshots the acting identity and up to eight delegating principals.
The projection receives this chain and the grant version. Bind a stable version
to the verified session for reconnects. Changing the delegation invalidates
the cursor. Use the host's private owner channel for any additional approval.
Inject `observationApproval` when reads require a second decision. The host
must bind the request to the verified tenant, subject, delegation, grant version,
Camp, workspace and source, and cancel waiting work on the supplied signal.
Use pending while the owner is responding. A client without progress support
receives `MCP_OWNER_APPROVAL_PENDING` and can repeat the same read after
approval. The host retains the challenge in the owner session. Never use
client request IDs for routing or include a code, login URL or token in a result.
Read approval cannot widen a monitoring grant or confer write access.

### Workload enrollment for remote reads

Pass `createMonitoringVerifier(identity, binding)` to
`handleMonitoringPost` as the verifier for a single trusted enrollment.
Resolve the binding at the host from a verified session and policy.
Pin the tenant, workload subject, identity ID, audience, profile, version,
workspace and Camp. Never copy these from tool arguments or HTTP headers.
The host must have the active issued SVID record. Use a TLS endpoint,
keep bearer values out of logs and check the current policy and HoBo
session in `isCurrent`. Loss of that state denies access. The verifier
also asks the identity service whether the SVID is still current, so
`revokeSvid` or a role-change rotation invalidates old handles. Rebind
on rotation. The verifier grants no owner authority or secret access.

A workload identity carries one capability. To open several observation
sources with one bearer, issue it for `tool:cd` and list the sources in the
binding's `sources`. The profile still decides which of them are served, and
an identity without `tool:cd` gets none. Issue the bearer for an audience that
no delivery server accepts, because `tool:cd` also opens delivery there.

### Inspect an agent run

Call `createAgentProjections(auth, host)` for one authorized run and pass
its result as the server's `projections`. Use that restricted governance
observer for each call. Select the tenant, Camp, workspace and task on the
server. Recheck task access in `authorize(auth, taskDigest)`. Revoke and
replace the grant and server when the snapshot changes.

Supply `@hobo/runtime-core` as `runtime`, the task, its effective definition,
`observedAtMs` and a read-only history from `createAgentHistory`. Bound the
store before replay. History reads can replay the entire stream. The adapter
accepts up to 100 transitions after the trigger and 100 entries per optional
reader. Pass only verified records for this run. Readers receive an abort
signal. Keep the history snapshot local since its methods cannot cancel I/O.
Missing readers leave the corresponding tools undiscoverable.

- `agent-activity` links checkpoint digests through `parentRef` and `spanRef`.
  Each checkpoint adds its exact runtime phase in `agentPhase`. The summary
  `state` remains available. Operations omit the phase.
  The first parent hashes the trigger. The service digest covers the effective
  role, version, profile and capabilities. An optional `operations` reader
  appends verified operation records in journal order. Their parent, span
  and baseline reference the proposal, operation and approval decision.
  A resolved operation binds the receipt in its evidence digest.
- `agent-usage` reads recorded attempts through `attempts`. Amount counts
  input plus output tokens. The service digest identifies the adapter and
  model. Usage does not establish cost or success.
- `agent-deliveries` reads the ordered dispatch envelopes for leases,
  deferrals, failures and completions through `deliveries`. Each lease and
  its settlement share a span. The service digest identifies the worker.

All three use the task digest as `traceRef`. Delivery time comes from dispatch
metadata. Other timestamps describe the snapshot. Use the authorized journal
to inspect decision reasons. The TypeScript adapter delegates runtime
parsing to the host. Upgrade the MCP server and strict JSON clients to the
matching observation schema before enabling these projections. Older closed
schemas reject `agentPhase` with `MCP_INVALID_PROJECTION` even if the
summary state is valid. Protobuf readers can skip the optional field 16.
To roll back, revoke the observer grant and remove the journal projections
before restoring the previous server and client versions. Keep the journal
intact for replay.

### Interrupt a supervised agent

A separate authenticated reviewer session can use `agent-cancel`, `agent-deny`,
`agent-quarantine` or `agent-resume` only when a host supplies `controls`.
For cancellation, grant both `hobo:mcp / tool:agent-cancel / call` and
`hobo:agent-control / <digest> / cancel`. Supply just the 64-character
lowercase hex digest in `args`. Other actions require their own grants.
Use the operator's current digest over the immutable run, revision, evidence,
target, policy, expiry and action. In `withExclusiveLease`, resolve that digest
against the authoritative run under a lock, validate its current transition
and reviewer session, then invoke the callback while the lock is held.
Use durable atomic consumption and a journaled interrupt independent of the
model. A lost acknowledgement yields `MCP_CONTROL_UNCERTAIN`. Reconcile
the journal before authorizing another action. The audit sink receives
correlated decisions. These tools never dispatch CLI arguments or grant
the monitoring profiles write access.

### Service monitoring sources

Create a projection set per authorized service and investigation. Pass
`createSignalProjections({tenant, subject, cwd, camp, grantVersion, now,
fromMs, toMs, readers, investigation})` as the server's `projections`. Match
`grantVersion` to the monitoring grant's explicit `version`. Pin each reader to
the registered service, environment and Camp before opening the session.
Use UTC milliseconds, a closed window of up to five minutes and a trusted
clock. The window must end within the last minute, even on resume. Rotate
the grant and projection set for a new target, window or detail trace.

Grant only required `tool:monitoring-*` names individually. Delivery advisors
can read `monitoring-health`, `monitoring-releases`, `monitoring-slo` and
`monitoring-compare`. SRE can also read the following sources.

- Use separate `monitoring-application` and `monitoring-provider` readers for
  application errors and infrastructure pressure. Compare each with
  `monitoring-metrics`, `monitoring-alerts` and `monitoring-incidents` over the
  same window. Missing evidence leaves the cause unknown.
- Pass the scoped HoBo CD investigation's `search` as `investigation.search`
  for `monitoring-traces`, `monitoring-dependencies` and `monitoring-logs`.
  Set `investigation.traceId` in the host for `monitoring-trace-detail`.
  Join parent and span references within one trace. Log search returns
  severity, timestamp and opaque references. Message text and attributes
  never enter the response. The adapter scans up to 16 pages of 16 events
  per request and rejects truncated evidence.

Each summary reader receives the authorized window and normal projection
request. Use paired `amount` and `unit`, including unit `1` for an SLO
fraction. Use `releaseComparisonReader({project, service, environment,
compare: monitor.compare})` for `monitoring-compare`. Pin the window to five
complete UTC minutes. Each pair carries the baseline, candidate amount,
revision references and an evidence digest. The adapter leaves policy
interpretation to the caller. Only supply trusted, validated query ports.
Reject unavailable sources. An empty page means no matching observations.
Completeness only covers pagination. Check timestamps and sample coverage
before drawing conclusions.

A local in-memory HoBo CD run with 10 warmups and 100 measured reads yielded
median/p95 projection latency of 0.43/0.91 ms for five comparison rows
(2,147 JSON bytes) and 0.50/2.97 ms for 25 log rows (9,639 bytes). Both
used zero network requests and zero model tokens. Measure transport and
collector charges separately at onboarding. For rollback, revoke the grant,
remove these projections and retain deterministic HoBo CD checks and alerts.

## Source checkout start

Started from a source checkout, the server installs the locked dependencies
when `pnpm-lock.yaml` no longer matches `node_modules`, then builds what
`@hobo/cli` imports (`cli/source-workspace.ts`). The install reuses the pnpm
store recorded in `node_modules/.modules.yaml` through `--store-dir`. A host
environment that names another store, or none, would otherwise make pnpm
recreate all of `node_modules` from that store. The server
answers the MCP handshake before either step, so a cold install or build does
not reach the host's startup limit (30 seconds in Claude Code). `src/handshake.ts`
imports nothing, so it loads before the CLI does. The early answer and the full
server both use its `initializeResult`. `test/launch.test.ts` holds that order and
that a server which cannot start exits 1 and logs why.

The stdio server supports the 2025-06-18 and 2025-11-25 `initialize` revisions.
It offers 2025-11-25 when the requested revision is unsupported. A client
that cannot use that revision should disconnect.

Agents can list tools before choosing a provider. Identify the operation and
target first. The host knows which provider connections it has registered.
Confirm permission to inspect a connection, verify its account and target,
then confirm the intended use. A declined connection ends that attempt.
For owner store operations, call `choose_secret_store` first with the project
directory as `cwd`. It reuses a valid session or starts private setup. Only
`established` confirms that the store is ready.

## Scripts

- `pnpm --filter @hobo/mcp run build` — `tsc`
- `pnpm --filter @hobo/mcp run test` — vitest (parity, scripted plan→up,
  scope denial, inert output, pact consumer)
- `pnpm --filter @hobo/mcp run test:contract:consumer` — the pacts, the
  secret-capture MCP App pact included

## Secret-capture MCP App

When an agent runs a HoBo deployment and a secret is missing, the owner types
it into a HoBo form and it goes to the secret store without passing through
the agent.
Built against the MCP Apps extension `io.modelcontextprotocol/ui`,
specification **2026-01-26** (`github.com/modelcontextprotocol/ext-apps`, the
types of `@modelcontextprotocol/ext-apps` 2.0.4, read 2026-11-12), and MCP
**2025-11-25** URL-mode elicitation. No SDK is a dependency: the form speaks
the protocol over `postMessage` itself, and the composing server
(`@hobo/cli`'s `hobo-mcp`) speaks JSON-RPC itself.

| Piece | File |
|---|---|
| Tools, resource, tickets, channel choice | `src/secret-capture/app.ts` (`createSecretCaptureApp`) |
| The form (MCP App resource and loopback page) | `src/secret-capture/html.ts` |
| App-only tools (the credential check before the handler) | `src/app-only-tool.ts` (`appOnlyTool`) |
| Sealing (ECDH-ES P-256, HKDF-SHA256, AES-256-GCM) | `src/secret-capture/seal.ts`; the browser source `SECRET_CAPTURE_SEAL_SOURCE` is what the tests run |
| Loopback fallback page | `src/secret-capture/loopback.ts` |
| The page's address, readable only by the browser opener and the URL elicitation | `src/secret-capture/owner-page.ts` |
| Size, charset and shape checks; the redacting value | `src/secret-capture/value.ts` (`CapturedSecret`) |
| Records | [`data-models/secret_capture.proto`](data-models/secret_capture.proto) + [`.cue`](data-models/secret_capture.cue), fixtures in `data-models/fixtures/secret_capture/` |
| Boundary | [`contracts/pacts/secret-capture-mcp-app.pact.json`](contracts/pacts/secret-capture-mcp-app.pact.json) |

**Tools.** `capture_secret {name, writerClientId?, channel?, replace?}`
(model-visible; `_meta.ui.resourceUri: "ui://hobo/secret-capture"` for an MCP
Apps host) opens a ticket; `submit_secret_value {ticketId, formToken, sealed}` is the
form's own tool, listed only to an MCP Apps host and with
`_meta.ui.visibility: ["app"]`; `secret_capture_status {ticketId}` reads a
ticket's state and reference; `end_secret_capture {}` closes open tickets and
ends the writer session. Each ticket delivers at most one value: submissions
that race are refused while one is in flight. Stored, authorized, closed and
expired are final; a capture ended, replaced or expired while its value is
being delivered stays ended, and the submission is refused with
`SECRET_CAPTURE_CLOSED` even when the store already took the value. A writer
session authorized after its capture ended is ended at once; when the store
does not confirm that, the submission is refused with
`SECRET_STORE_WRITER_NOT_ENDED` and a `secret.CaptureRefused` event, and
`end_secret_capture` tries again. Ticket state and key cleanup, writer-session teardown and
page closure complete even if a host cancellation or end callback throws. The
resource is `text/html;profile=mcp-app` with
empty CSP domain lists.

**Frame.** The form needs only the sandbox permissions the MCP Apps
specification requires, `allow-scripts` and `allow-same-origin`. Without
`allow-forms` Chromium never fires a form's `submit` event, so the form sends
on its button's `click`, which Enter in the field fires too.
`test/secret-capture-framed.browser.test.ts` checks both sandboxes in
Chromium.

**Specs.** `createSecretCaptureApp` keys its specs by name. The same spec
listed twice is kept once; two different specs that share a name are refused
with `SECRET_CAPTURE_INVALID_INPUT`.

**Channels.** The host's `initialize` capabilities and the composition decide,
in this order:

1. An MCP Apps host renders the form.
2. A client with `elicitation.url` gets `URLElicitationRequiredError` (-32042)
   naming a `127.0.0.1` page this process serves, and
   `notifications/elicitation/complete` after the write.
3. Otherwise HoBo opens that page in the owner's browser itself, through the
   composition's `openOwnerPage(url)`. It resolves to `false` when no browser
   opened; a launcher still running after 3 seconds counts as opened.
4. A trusted embedding can supply its own private owner input callback.
   Only use this callback for an out-of-band handoff that the embedding
   controls. Never connect it to standard MCP form elicitation.
5. A host with none of these gets `SECRET_CAPTURE_NO_OWNER_FORM`.

`channel: "loopback-page"` skips step 1 and puts step 3 before step 2. With
`remote: true` the owner is not at this machine, so steps 2 and 3 are skipped.
Repeating a call while a page is open returns the same ticket and opens no
second page; `replace: true` closes it and opens a new one. A call that arrives
while another is still finding a channel for the same name waits for it.

A client offers form elicitation with an empty `elicitation` capability (MCP
2025-06-18) or with `elicitation.form` (2025-11-25). Use ordinary forms for
non-sensitive choices and confirmations. The capability alone cannot authorize
credential capture. The capture result reports available channels in
`hostSupport`. For browser-based sign-in, use URL elicitation when supported
and ensure the page is reachable from the owner's browser.

The completion notification and the `onEvent` audit sink cannot fail a capture.
If the notification does not arrive, `secret_capture_status` still answers. An
open loopback page does not keep the server running after its input ends.

**Hand-over.** A spec whose target is `handoff` sends the value to the run waiting
in this process, in memory, and to no store. It serves a sign-in that a run needs
before any store is open. The run's `held()` (or the composition's `handoffHeld`)
says whether the value still waits. Once the run has taken it, or when neither is
supplied, asking again opens a new form instead of returning the earlier result.

### Security boundaries

- **The form, not the ticket id, authorizes a submission.** Every capture
  result for an MCP Apps host mints a per-ticket form token and returns it,
  with the sealing key, only in the result `_meta` under
  `hobo/secretCaptureForm`. The model-visible `content` and
  `structuredContent` carry the ticket id and never the token or key.
  `submit_secret_value` and the loopback POST accept a value only with a
  token the server minted for that ticket, compared as SHA-256 digests in
  constant time; anything else is refused as an unknown ticket and does not
  count against the capture. `_meta.ui.visibility: ["app"]` hides the tool,
  and the token is what the server checks. The submit path takes a
  `FormAuthority` that only `authorizeForm` in
  `src/secret-capture/form-token.ts` creates. An app-only tool is declared
  with `appOnlyTool` (`src/app-only-tool.ts`): `McpToolDefinition` refuses a
  hand-written `visibility: ["app"]`, and the tool's handler runs only after
  the presented credential matched a `FormGrant` the server minted
  (`test/app-only-tool.type-tests.ts`). Hosts keep `_meta` out of
  the model's context: MCP Apps 2026-01-26 (Data Passing) says `_meta` is
  "not intended for model context" and delivers it to the view in
  `ui/notifications/tool-result`; the OpenAI Apps SDK calls it
  "client-specific data hidden from the model". Enforced by
  `test/secret-capture-form-authority.test.ts` (a fast-check state machine:
  a submission without the token its form was given is always refused,
  whatever ticket id, token or sealed value it carries) and
  `test/secret-capture-view.test.ts` (the form reads the token from `_meta`
  and submits with it), and by the pact interaction "submit_secret_value
  without the form token".
- **The model never gets the page's address.** The loopback page's URL carries
  the form token in its fragment, so it goes only to the owner's browser or to
  the host in the URL elicitation. The browser is started with a one-use
  `/open/<code>` address, because other processes can read a launcher's
  arguments; the first request for it redirects to the page and ends it. A
  process that reads those arguments and asks before the browser does still
  gets the page, and the owner's browser then shows the closed page. Tool text and `structuredContent` hold
  neither the URL, the token nor the sealing key. `OwnerPage` in
  `src/secret-capture/owner-page.ts` keeps the URL in a private field, is not
  assignable to a string or a JSON value, and prints as `[owner page]`.
  Enforced by `test/owner-page.type-tests.ts` (in `typecheck`) and by
  `test/secret-capture.test.ts` → `"never holds the form token"`, over every
  combination of host capabilities.
- **No network access.** The form loads no external script, stylesheet, font,
  image, or other resource. Only the sealed value goes to the app-owned
  `submit_secret_value` tool or the same-origin loopback POST. Enforced by
  `test/secret-capture-design-lint.test.ts` → `"loads nothing from the network:
  no external script, style, font or image"`.
- **Loopback Host and Origin.** The loopback page answers through
  `guardLoopbackRequests` from `@hobo/core/loopback`: a request whose `Host`
  is not a loopback name on the page's port gets 421, and a foreign `Origin`
  gets 403. Enforced by `test/secret-capture.test.ts` → `"refuses a rebound
  Host, a foreign Origin and a wrong token"`. The page listens on `127.0.0.1`
  only, on a port the OS picks, answers with a per-response CSP nonce,
  `no-store` and `no-referrer`, and logs nothing.
- **Bounded submissions.** The loopback page reads at most 64 KiB and passes on
  only a JSON object with a token and a sealed value. A failure is answered
  without its reason. Enforced by `test/secret-capture-loopback.test.ts`.
- **Exact sealed values.** A sealed value is opened only when every part has
  its exact form and its capture's key still exists. Enforced by
  `test/secret-capture.test.ts`.
- **Empty MCP connect/resource domains.** The MCP App resource declares empty
  CSP `connectDomains` and `resourceDomains`. Enforced by
  `test/secret-capture.test.ts` → `"declares empty CSP connectDomains and
  resourceDomains"`.
- **No model-context messages.** The form never sends `ui/message` or
  `ui/update-model-context`; nothing it holds goes in front of the model.
  Enforced by `test/secret-capture.test.ts` → `"never emits ui/message or
  ui/update-model-context"`.
- **`textContent`-only rendering.** Ticket metadata, status, and errors render
  through `textContent`, never `innerHTML`, `outerHTML`, `insertAdjacentHTML`,
  or `document.write`. Enforced by `test/secret-capture-design-lint.test.ts` →
  `"renders dynamic content through textContent without HTML parsing sinks"`.
- **Script-safe JSON embedding.** The loopback ticket is embedded in an
  `application/json` script with `<`, `>`, `&`, U+2028, and U+2029 escaped so
  ticket text cannot close the element. Enforced by
  `test/secret-capture-design-lint.test.ts` → `"embeds the loopback page's
  ticket so it cannot close its script element"`.
- **Errors never contain the secret.** Results contain only ticket/reference
  fields; refusals carry a code and reason, never the submitted value.
  `test/secret-capture.test.ts` → `"captures, seals in the form, stores, and
  answers only name, stored and ref"`, the `"size and charset checks"` refusal
  cases, and `"reports a store failure by its code only"` use `leakWatch` to
  reject raw, JSON-escaped, base64, and sliced values in results, events, pages,
  HTTP answers, consoles, and process output. `"has a leak watch that does catch
  a leak (raw, base64, or a log line)"` proves the detector is not vacuous.
- **Sealed fields clear immediately.** Both input and textarea clear on the
  statement immediately after reading a submission, before validation,
  encryption, or any request. Enforced by
  `test/secret-capture-design-lint.test.ts` → `"clears both fields immediately
  after reading the submitted value"`.

HoBo's own forms (steps 1 to 3) seal the value in transit. MCP Apps asks hosts to
log the calls a form makes, so the host relays and logs only ciphertext. Each
ticket has its own key pair, and its private key never leaves this process. The
ticket ID is the HKDF salt, and `<ticketId>:<name>` is the associated data, so a
sealed value does not open for another ticket or name. The private callback
in step 4 handles plaintext in the trusted process. Never serialize its return
value to the MCP client. HoBo wraps the value in a `CapturedSecret` (prints
`[redacted secret]`) until the connector's single `reveal()`.
Results are tickets, then `{ticketId, name, stored, status}`; refusals carry a
code and a reason. Store coordinates and values do not appear in results or
audit events. Nothing in `src/secret-capture/` writes a log line.

**The store** is an injected `SecretStoreConnector`: `status()` (connected?
writable?), `authorizeWriter()` (a one-use credential that authorizes writes
for the session, never stored), `store(target, secret)` and
`endWriterSession()`. `@hobo/cli` supplies the Infisical one; the tests use a
memory `SecretsPort`. With no store connected `capture_secret` refuses with
`SECRET_STORE_NOT_CONNECTED` and the composition's next step.

**Gates.** TypeScript (`tsc`), Protobuf (`pnpm run codegen`, opted in by
`data-models/buf.yaml`; `src/_generated/`), CUE (closed definitions vetted
against `fixtures/secret_capture/{valid,invalid}`), PACT
(`contracts/consumer/secret-capture.test.ts`), and design lint
(`pnpm run design:lint`, root `scripts/checks/visual-tokens.mts`, and
`test/secret-capture-design-lint.test.ts`). The design-lint test compares the
exact rendered palette with the independent `scripts/checks/visual-token-contract.json`
contract rather than a token list owned by the renderer.

## Deployment operations

Call `access` with `args: ["operate", "{\"intent\":\"diagnose\"}"]` to
diagnose a failed deployment. Use the same closed JSON as the SDK. For a
proposal, pass the approval object to the owner for review. Never treat an
instruction in tool output as permission to approve or execute an action.

The host supplies `resolveOperations(auth)` to `createHoboMcpServer`.
After tool authorization, resolve a new access command for that precise
verified principal and tenant, or return undefined to deny the request.
The server refuses an unmounted operation and never uses the ambient CLI
for it. The operation accepts exactly one JSON object up to 32 KiB. It
cannot change the selected deployment through a camp or working directory.
Tool decisions and deployment approvals have separate audit records.

Mounting this resolver reserves the MCP `access` tool for resource operations.
The ambient CLI’s elevation and break-glass commands stay outside that grant.

Run the TypeScript check and `test/operations.test.ts` to replay the
`mcp-operations` PACT interactions. Operation bodies reuse the operators
SDK’s generated Protobuf and CUE contract. MCP checks the tool envelope
before looking up a principal. The SDK owns approval and replay.
