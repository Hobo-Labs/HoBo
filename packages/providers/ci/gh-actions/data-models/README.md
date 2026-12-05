# GitHub Actions boundary contracts

`jit_bootstrap_response.proto` owns the single-use confidential JIT response.
Never persist its encoded runner credential in events, logs, operation records,
or caches.

`onboarding.proto` owns the account-bound installation principal, reviewed files
and plan, setup operation and pull-request result, and GitHub App manifest.
`onboarding.cue` constrains both these messages and the JIT response; valid and
invalid fixtures run through schema-tools. Generated TypeScript lives under
`src/_generated/` and is regenerated from protobuf.

`relay_mcp.proto` owns what the relay's MCP server returns: the lease, queued
job and event views, their lists, the relay status (with whether the host
reads a mesh), the quarantine views, and setup mode's
`RelayMcpSetupStatus` and `RelayMcpSetupResult` (entry names and outcome codes;
the `relay-mcp-setup-*` invalid fixtures pin that neither carries a value or a
store reference).
Each is a deliberate subset built field by field; `onboarding.cue` closes them,
and the `relay-mcp-*` fixtures pin that an event's stored `detail` or a lease's
sandbox identity does not fit a view, and that a cursor is an opaque token,
never a journal position.

`relay_owner_login.proto` owns the relay's owner sign-in messages: the device
authorization, token request, sealed session, credential request and
short-lived credential, and the refusal. `relay_owner_login.cue` closes them;
the `fixtures/relay_owner_login/` corpus pins that the verification URI is
GitHub's, a session lasts at most eight hours, a credential at most an hour, a
locator outside `owner://` and `github-app://` is not a request and an unknown refusal is not an error.

`relay_mcp_oauth.proto` owns the JSON documents of the relay's MCP OAuth
authorization server: the protected resource metadata (RFC 9728), the
authorization server metadata (RFC 8414), the dynamic client registration
request and the registered public client (RFC 7591), the token response and
the OAuth error. `relay_mcp_oauth.cue` closes them; the
`fixtures/relay_mcp_oauth/` corpus pins that a redirect is https, http
loopback or a private-use scheme (never remote http or a script scheme), that
at most four redirects register, that a client authenticates with `none`
only, that an access token lasts at most an hour, that the resource is the
relay's `/mcp` and that an unknown OAuth error is not an error.

The relay mesh's records (`mesh.proto`, the `#Mesh*` definitions and the
`mesh-*` fixtures) are gone: the box worker is a HoBo Fleet member, and the
fleet's records live in `packages/fleet/core/data-models/`. The hosted fleet verdict and its
reporters (`fleet_verdict.proto`, ADR-0180) are retired with the hosted verdict
routes (ADR-0181): the file, its generated code, its CUE definitions and its
`fleet-verdict*` and `fleet-reporter*` fixtures are gone. The slip's reasons
come from `fleetVerdict` in `@hobo/fleet-core/observation`.

`routing_slip.proto` owns the routing slip (ADR-0181): the box relay's
current routing answer for one repository, one route per class (`pr`, `fork`,
`trunk`: runner, tier and a reason code), with its issue and expiry times and
the writing dispatcher's fleet member id (rank 0 of the fleet's
`DISPATCHER` members) and commit. It is the message of a parentless commit
at `refs/hobo/routing-slip`. `#RoutingSlip` in `onboarding.cue` constrains it,
and `#RunnerRouting` the committed `runnerRouting` policy in `.hobo/ci.json`
(no proto: it is authored JSON, parsed by zod in `src/runner-routing.ts`).
Its `selfUpdate` block (`enabled`, `intervalHours` 1-168) sets how often the
box relay looks for a newer `main` (ADR-0181, 3.8);
`runner-routing-self-update-interval.json` pins that an interval of zero is
invalid.
`src/routing-slip.ts` is the only place a slip is parsed and written; the
route job's dependency-free reader `scripts/ci/runner-routing.mts` agrees with
it on every fixture. The `routing-slip*` fixtures pin that an expired slip, a
wrong repository, an unknown or missing class, a figure in a reason, a
generic label and a reason its tier disagrees with are invalid; the
`runner-routing*` fixtures pin the committed defaults and refuse a generic
label or a trunk split that leaves no shared slot.

`relay_cache.proto` owns the records the hosted relay keeps in its cache
(ADR-0179): the lease record (the `hobo.ci.Lease` as JSON, its job key,
requeue generation and latest intents), the job record (taken marker, pending
demand, assignment fence and terminal tombstone in one value), the per-account
in-flight index, the pending set, the webhook dedupe marker and the sandbox
egress binding. `onboarding.cue` constrains them; the `relay-cache-*`
fixtures pin that a job record's lease id is a UUIDv5 (deterministic, never
random), that a job state is one of four, and that a delivery marker never
holds the body. `src/relay-cache/` is the only place they are read and
written; the key and TTL of each is in the package README.

The shared account, connection, revisioned policy, setup request, control-token
binding, job, lease, and audit-event messages belong to
[`@hobo/ci-core`](../../../../ci/core/data-models/ci.proto). Account policy includes durable Broker
budget-signal cycles and crossing state. The Station bridge consumes its generated
budget-signal and routing-policy messages.

GitHub REST responses, signed webhook payloads, and OIDC claims remain native
GitHub JSON parsed at their external boundaries. A generated onboarding plan is
reviewable intent, not an authorization token: the control API authenticates the
account, restricts installation ownership, and applies its stored server-owned
plan. Connecting requires the reviewed setup pull request to be merged and the
protected bridge ref to match the verified source.

Run scoped generation and drift checks from the monorepo root:

```sh
pnpm codegen --filter packages/providers/ci/gh-actions
pnpm codegen:check --filter packages/providers/ci/gh-actions
```

`machine_worker.proto` owns the machine worker's records (ADR-0183):
`StoredMachine`, what `machine.json` under HOBO_HOME's `ci/machine/` holds
(the machine's id and name; its key stays in its own file), and `WorkerEvent`,
each `worker.*` line `hobo ci machine connect --events` prints. Its
type-specific fields are proto3 `optional`, so a zero busy count or a `false`
pause is printed rather than dropped. `machine_worker.cue` constrains both,
one closed branch per event type, and ends with
`#MachineWorker: *#MachineWorkerRecord | #Onboarding` so the package-wide
fixtures still vet against it. Its own fixtures, under
`fixtures/machine_worker/`, pin that a stored machine holds no key or token,
that a job event carries no runner configuration, that a refused job names no
runner, and that an unknown type or refusal reason is invalid.
`src/machine-worker/records.ts` is the only place they are parsed and written.

Installed runner offers identify their provider account and supply one runner label. Integration registrations take an array of labels and their own authentication shape. The schema checks both shapes against their respective rules. [Provider rules](ci_provider_rules.cue) · [Document fixtures](fixtures/)
