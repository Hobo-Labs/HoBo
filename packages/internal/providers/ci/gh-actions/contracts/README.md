# HoBo CI GitHub Actions contract coverage

Digest-pinned container images for the Pact Broker lane live in
[`pinned-container-images.json`](pinned-container-images.json) (shared with
[`compose.pact.yml`](compose.pact.yml) and
[`test/pinned-postgres-testcontainers.test.ts`](../test/pinned-postgres-testcontainers.test.ts)).
Each entry keeps its tag for readers and compose. `parsePinnedImage` hands
Testcontainers the digest alone (`postgres@sha256:…`): with a tag and a digest,
dockerode pulls the tag as the repository, the pull fails inside a stream
Testcontainers does not check, and container create reports `No such image`.
The Testcontainers suite runs only when `HOBO_DOCKER_LANE=1`, which a Docker
lane sets; with the variable set and no Docker engine it fails instead of
skipping. Ordinary workspace shards never start it, even on a runner that has
Docker.
Production relays run `hobo ci serve` from the HoBo CLI image, using the
[`../deploy/`](../deploy/README.md) manifests;
[`../deploy/Dockerfile`](../deploy/Dockerfile) builds the relay operations image
(multi-stage, non-root `1000:1000`).

The [local runner Pact Broker lane](LOCAL-RUNNER-PACT.md) adds generated Pact
consumer contracts, native provider verification, real broker publication and
version-matrix gates for local CI. It explicitly retains unverified GitHub
provider status. The table below lists the local contract checks.

Every provider test here runs the one relay core (`HostedRelay`, its runtime,
`createHostedControlPlane` and the shared HTTP handler) over `SqliteCiStore`;
there is no second relay implementation behind any of these artifacts.

The Pact artifacts in this directory are hand-authored boundary expectations.
Consumer tests exercise shipped code with strict injected remote responses;
provider tests exercise the relay over real loopback HTTP. They do not claim
GitHub or vendor verification, a published Pact broker, or a live runner pass.

| Artifact | Executed boundary |
| --- | --- |
| `github-app-boundary.pact.json` | Signed App JWT exchange, installation credentials, dispatch and JIT registration, error and redirect handling |
| `github-runner-service.pact.json` | Runner OAuth sign-in and broker session, job acquisition and completion against injected fixture responses |
| `github-simulator-rest.pact.json` | Hand-authored from GitHub's REST documentation and its OpenAPI description: one interaction per route the test GitHub simulator serves, named by its documented route template, with the documented example body, the documented error bodies, every documented query parameter and the workflow_job and workflow_run webhook schemas. `src/testing/pact-github-routes.ts` lays the simulator's state over these bodies and refuses any route, query parameter, request field or answer field they do not record. No provider has verified this pact. |
| `relay-boundary.pact.json` | Signed webhook intake into the inbox, then the tick's reservation and dispatch, and single-use authenticated JIT claims |
| `http-boundary.pact.json` | The shared Fetch handler behind the Node adapter: committed and duplicate deliveries, an unsigned delivery, readiness with its engine map, and the JIT claim envelope. Every host of the relay serves this handler |
| `mcp-boundary.pact.json` | The MCP server at `/mcp` without sessions, as every host serves it: credential, scope and origin refusals, initialize without subscriptions, the tool and resource lists, an event read after a cursor, a wait that ends without news, queued jobs, status with its limits, the fleet member tool and resource answering `configured: false` on a host with no fleet, a write refused for want of `operations:write`, a lease the account does not own reported as absent, a cursor not issued to the account refused as invalid input, and a request refused for carrying too many messages |
| `onboarding-boundary.pact.json` | App/installation/repository discovery, reviewed setup branch and pull request, merged-source verification and protected bridge connection |
| `control-plane-boundary.pact.json` | Account authentication and scopes, revisioned desired policy, stored setup operations, lease reconciliation, and the mesh node list (`GET /v1/mesh/nodes`): refused without a credential, and `mesh: "not-configured"` on a relay with no mesh |
| `ci-budget-routing.pact.test.ts` (generates its contract in a temporary directory) | The policy read and write between the Station budget bridge (`createHostedCiBudgetRoutingBridge` from `@hobo/ci-core`) and the account control API: a Broker threshold crossing goes through the shipped `createCiRelayClient`, and the generated contract is verified against `createHostedControlPlane`. It clears the proxy variables while verifying, because Pact's verifier proxies loopback requests too |
| `vercel-usage.pact.test.ts` (generates its contract in a temporary directory) | A Vercel team's billing charges read by `VercelSandboxUsageReader`: a month with Sandbox usage, an empty month, a refused token and an outage. Vercel has not verified it |
| `scoped-budget-signals.pact.json` | Current-period reset, crossing, recovery, ordered replay, and refusal of foreign-period or unscoped recovery facts over local HTTP |
| `service-boundary.pact.json` | Service readiness, and refusal of an authentic delivery while the Node host is not ready, over HTTP |
| `cloudevents-http-sink.pact.json`, `otlp-http-traces.pact.json` | The telemetry sinks: a CloudEvents batch in the HTTP binding's batched content mode, and an OTLP/JSON trace export at `/v1/traces`, replayed through `pactBackedTransport` by `../test/cloud-events.test.ts` and `../test/relay-trace.test.ts`. Hand-authored from the two specifications; no receiver or collector has verified them |
| `actions-backend.pact.json` | Portable pipeline execution through the Actions backend |
| `relay-answer.pact.json`, `relay-answer-webhook.pact.json` | Relay mode: the GitHub REST calls the answerer makes (job reads, one-job runners with the organization fallback and 409 fence, run and job lists, the leftover-runner sweep, `.hobo/ci.json`) and the signed `workflow_job` deliveries it receives, driven by `relay-answer.consumer.test.ts` |
| `github-runner-service.pact.json` | The Actions runner protocol a one-job runner speaks (ADR-0183), read from `actions/runner` (MIT): the token exchange with a signed client assertion, the broker session, the long poll with and without a job offer, the acknowledgement, acquiring and completing the job, and deleting the session, driven in order through `GithubRunnerServiceClient` over `pactBackedTransport` by `../test/runner-protocol-pact.test.ts` |
| `read-api.pact.json` | The relay's read API (`GET /ci/accounts/self/...`): the runner order, route decisions, machines, runs and a run attempt's jobs, signals, job times and usage, a token without the read scope, another account's repository, and a host that keeps no run history. `read-api.consumer.test.ts` drives `ReadApiClient`; `read-api.provider.test.ts` answers every interaction from `createReadApi` |
| `mcp-insights.pact.json` | The eight read-only MCP insight tools: their list, each tool's answer, a credential without the read scope, another account's repository, and a stateless host with no route journal, executed against the tools by `mcp-insights.provider.test.ts` |
| `github-machine-worker.pact.json` | The REST requests `hobo ci machine connect` sends with its owner's token, driven by `github-machine-worker.consumer.test.ts` |
| `github-org-admin-recheck.pact.json` | The organization membership read the relay makes with an installation token when an MCP client refreshes its OAuth session, so an owner who lost admin rights is signed out; driven by `github-org-admin-recheck.consumer.test.ts` |
| `github-runner-labels.pact.json` | Adopting an existing self-hosted runner: the signed-in user, the repository, its runners and runner groups, the organization's runners, and adding and removing the adoption label on either scope, driven through `listAdoptableRunners`, `adoptRunner` and `releaseRunner` by `github-runner-labels.consumer.test.ts`; its edge states (public or user-owned repository, unreadable organization, no admitting group, offline runner, label limit, missing architecture, colliding adoption labels) serve `../test/runner-adoption.test.ts` over `pactBackedTransport` |
| `github-billing-usage.pact.json` | The Actions minutes reader: an organization's and a user's plan and this month's billing usage, a locked organization, the not-found answers for the wrong account kind, and a read refused for want of the billing permission, driven through `GithubMinutesReader` by `github-billing-usage.consumer.test.ts` |
| `relay-checks.pact.json` | What runner-less checks read of GitHub: the pull request a run names (or, for a `pull_request_target` run from a fork, the open pull requests from its head), `.hobo/ci.json` at the base branch, and the commit archive with its redirect to codeload, driven by `relay-checks.consumer.test.ts` |
| `depot-usage.pact.json`, `namespace-usage.pact.json`, `warpbuild-usage.pact.json` | Hand-authored. Provider usage sync: one month's usage read from each vendor's documented API and a refused credential, plus Depot's empty month and internal error, replayed through `pactBackedTransport` into `DepotUsageReader`, `NamespaceUsageReader` and `WarpbuildUsageReader` by `provider-usage.consumer.test.ts` and `../test/provider-usage.test.ts`. No provider has verified this pact. |

`control-plane-client.consumer.test.ts` checks the typed SDK against applicable
control-plane interactions and separately tests its remaining methods, strict
protobuf wire parsing, credential handling and error behavior.
`backend-swap.consumer.test.ts` runs the same portable pipeline cases through
Actions, Dagger and Cloudflare implementations. Negative wire cases stay in the
owning HTTP provider tests; client coverage does not fabricate requests for
payloads its API cannot express.
`../test/scoped-budget-signals.test.ts` executes every scoped signal interaction
against the shipped local control plane and separately exercises its typed client
with actual Broker fold output. Provider billing and native spending bounds are
outside this contract.

The hand-authored GitHub REST pacts `github-billing-usage.pact.json`,
`relay-checks.pact.json`, `app-registration-boundary.pact.json`,
`github-user-admin.pact.json`, `github-app-verification.pact.json`,
`github-oauth-session.pact.json`, `github-relay-owner-sign-in.pact.json` and
`github-app-webhook-deliveries.pact.json` are replayed through `pactBackedTransport` by the tests the
[inventory](pact-inventory.md#github-rest-pacts-replayed-through-pactbackedtransport)
names. No provider has verified these pacts.

Run the owning package suite from the monorepo root:

```sh
pnpm --filter @hobo/ci-gh-actions test
```

The owning Vitest configuration honors `HOBO_TEST_TIMEOUT` for test and hook
budgets (10 seconds by default). The native GitHub CLI Pact sequence keeps its
30-second default and honors the same override when workspace builds contend for
CPU; final gates use `HOBO_TEST_TIMEOUT=60000`. This changes only the test harness
budget: provider operation deadlines and CLI subprocess guards remain enforced.

The [connected acceptance lane](../acceptance/README.md) additionally runs the
shipped service, automatic worker, SQLite journal, OIDC/JWKS validation, JIT
claim, host process and actual `act` jobs. A strict local remote boundary supplies
provider APIs. It verifies zero-cost routing, paid-price selection, provider
and account budgets, replay and restart. Live GitHub queue consumption and nested
runner compatibility on vendor machines require execution evidence from those
machines.
