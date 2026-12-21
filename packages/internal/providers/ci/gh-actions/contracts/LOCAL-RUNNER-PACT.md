# Local CI integration contracts and broker gate

The local runner itself is gone: a developer machine is an enrolled
`PERSONAL` fleet executor running `hobo fleet run`. What remains here is the
relay's own local contract (`HoboCiLocalWorkflowAcceptance` →
`HoboCiLocalRelay`). The lane uses Pact JS 17.1.5 with Pact Core 20.2.1, its native Pact mock server/verifier,
and a real PostgreSQL-backed Pact Broker. Consumer tests generate the artifacts;
the owning provider's actual HTTP handler verifies them. Legacy hand-authored
contracts elsewhere in this folder keep their existing coverage and are not
implicitly broker-verified by this lane.

## Generated contracts

Run `pnpm --filter @hobo/ci-gh-actions test:pact` after the workspace build.
The [consumer test](https://docs.pact.io/implementation_guides/javascript/docs/consumer)
generates the contract in a fresh temporary directory and deletes it after
[provider verification](https://docs.pact.io/implementation_guides/javascript/docs/provider).
The harness checks all state setups and admission teardowns as well as HTTP responses.

Keep generated JSON out of Git. Commit test code and deterministic example inputs.
The staged guard detects Pact JS and Rust metadata even in ordinary JSON filenames.
The relay publisher requires the expected participants, Pact JS metadata and
nonempty interactions. Existing hand-authored fixtures remain local replay inputs.
See [why Pact files are generated](https://docs.pact.io/faq#why-are-the-pacts-generated-and-not-static)
and [how to share them](https://docs.pact.io/getting_started/sharing_pacts).

The deployment gate queries the broker without loading the native verifier or
the relay test harness. To benchmark startup, time five fresh gate processes
against the same loopback broker and compare median wall time.

## Broker workflow

The Compose catalog pins [Pact Broker 2.125.0](https://hub.docker.com/r/pactfoundation/pact-broker/tags?name=3.3.1-pactbroker2.125.0) by digest. When updating it, change both the catalog and Compose file, then verify the exact version pair and the negative cases against a fresh local database.

For the full broker workflow, install act v0.2.89 at `.tools/ci/act` or pass
`--act /absolute/path/to/act` to `test:pact:broker`.

```sh
pnpm --filter @hobo/ci-gh-actions pact:up
pnpm --filter @hobo/ci-gh-actions test:pact
pnpm --filter @hobo/ci-gh-actions test:pact:broker --version "$(git rev-parse HEAD)" --branch local
pnpm --filter @hobo/ci-gh-actions pact:can-deploy --version "$(git rev-parse HEAD)"
```

`pact:up` waits for database and broker health. The broker binds to loopback port
9292; its database is not published. Images are digest-pinned, and its named
volume retains contract/version history across restarts. The fixed database
password is for this isolated local fixture only. Set `HOBO_PACT_BROKER_PORT`
and `PACT_BROKER_BASE_URL` together when changing the local port. To stop this
development broker without discarding history, use:

```sh
docker compose --project-name hobo-ci-pact -f packages/internal/providers/ci/gh-actions/contracts/compose.pact.yml down
```

An existing shared broker that accepts unauthenticated reads and writes can
replace the local broker through `PACT_BROKER_BASE_URL=https://your-broker.example`;
the script reads no broker token from its environment, so a broker that needs
one refuses it. Embedded URL credentials, plaintext
remote brokers, redirects, malformed responses and missing verification fail
closed. Use a reviewed source commit as `--version`. A published version cannot
be replaced with a different contract; publish the new source version instead.

## Scenario coverage

| Scenarios | Pact participant boundary | Execution |
| --- | --- | --- |
| Zero-budget admission, busy host, duplicate delivery, disabled/expired capacity | `HoboCiLocalWorkflowAcceptance` → `HoboCiLocalRelay` | Generated consumer Pact and actual relay HTTP verification |
| Public/fork/PR demand, revoked connection | Same | Independent provider states; no demand recorded after the tick |
| Valid JIT, disabled/expired/revoked authority, wrong host, repeated/completed claim | Same | Shipped `claimRunnerJit` consumer and actual relay HTTP verification |
| Repository/attempt/SHA/workflow identity mismatch, completed host, revoked original workflow | Same | Separate negative JIT provider states |
| Invalid identity, unknown lease, malformed/unsigned/bad-signature webhook, API outage, health and unknown route | Same | Status, response body and no-store headers verified |
| Matrix/needs/outputs/artifacts/continued failures and provider swapping | Actual act corpus prerequisite | All 12 corpus scenarios run, including both routing objectives and a budget refusal that launches no jobs |
| Two local jobs, capacity withdrawal, zero settlement and durable restart/replay | Connected acceptance prerequisite | Shipped relay/outbox/OIDC/JIT/host path with strict local remote fixtures |
| Missing JIT, wrong provider and skipped original job | Acceptance fault prerequisites | All three executions must fail |
| Missing/failed verification, version skew and changed contract under the same version | Real broker matrix and publication client | Missing/failed/skewed pairs block; immutable-version replacement is refused |
| Broker URL/credential/response guards and the deployment gate | Broker-client prerequisites | Real loopback client/CLI tests run before publication |

A signed delivery is committed to the relay's inbox and acknowledged before it
is admitted, so the HTTP answer of an admission interaction is `accepted`
(`ignored` when no connection binds the repository) and an outage of the GitHub
API no longer turns the delivery away. The admission decision of each state is
asserted after the relay's worker tick, in the provider state's teardown: one
dispatched `local` lease for an available or redelivered job, queued demand
and no lease for a busy, disabled or expired host, and no recorded demand for
public, fork, pull-request or revoked demand. A state handler that throws
fails the verification; Pact alone only logs it. Policy changes are stored
through the same rules a host applies: the store refuses to remove a connection
under an active lease, so the revoked claim state narrows the connection's
trusted branches instead.

The relay contract contains 31 separately generated interactions. Tests assert exact scenario inventories, so a
skipped or duplicated interaction fails. Pact handles protocol compatibility;
OS process lifecycle and executed workflow evidence remain explicit prerequisites.
The local acceptance consumer models synthetic webhook delivery and invokes the
shipped bootstrap client for JIT claims. It does not represent a contract
authored or verified by GitHub.

## What the broker approves

`test:pact:broker` is a validation lane. It first executes the native and workflow
prerequisites, then publishes the consumer contract and its branch/version
metadata. It fetches the exact relay contract back from the broker for provider
verification, publishes that result, and queries exact-version compatibility.
An intentionally broken provider uses a separate negative-control version and
branch. Its failed verification must appear in the broker matrix; an absent
result is insufficient to pass that test. Evidence, generated Pacts and the
matrix report live under ignored `.hobo/ci-local/pact-evidence/` unless
`--evidence` specifies another directory.

The lane does not establish live GitHub queue assignment or vendor runner
compatibility. These remain visible unknowns, not synthetic success.

The verifier worker only fetches contracts from the configured broker. Pact JS's
Node proxy currently ignores `NO_PROXY`; this isolated worker routes its local
provider directly and preserves remote broker proxy access through `ALL_PROXY`.
Normal runtime proxy/credential configuration is unchanged.

TypeScript checks the consumer/provider harness and scripts. Existing Protobuf
and CUE gates protect the offer, policy and JIT response families. The broker
client parses untrusted matrix results with Zod; its private evidence report is
operational test output rather than a new application event or public DTO.
