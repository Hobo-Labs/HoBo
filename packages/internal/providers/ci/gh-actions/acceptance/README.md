# Connected relay and runner acceptance

Run from the monorepo root after building `@hobo/ci-core` and installing the pinned
act v0.2.89 with the package's `act:install` script:

```sh
node --import ./scripts/lib/ts-loader.mts packages/internal/providers/ci/gh-actions/scripts/acceptance.ts --act /tmp/hobo-ci-tools/act --evidence /tmp/hobo-ci-acceptance
```

Add `--jog --manifest` to run [manifest.yml](manifest.yml). Its plain
`runs-on: hobo` asks for a named machine by workflow path and job in the
simulated commit. An undersized offer must lose to the 4 vCPU Jog offer.
The test checks the compiled requirements on the durable lease.

The harness runs the shipped pre-job hook under Bash before launching act.
It verifies the host identity for both registration and assignment. Run
`--jog --manifest --fault wrong-runner` to verify that an in-progress job
with a different numeric runner ID cannot reach the composite action.
GitHub's delivery of the hook to a live runner remains a separate check.

Add `--jog` to exercise [jog.yml](jog.yml) with the exact requested label
`hobo@jog` and a native `jog-4vcpu` offer. The simulator supplies a GitHub App manifest at the run SHA, a 4 vCPU and 16 GB requirement, and a fresh private repository grant. The runner checks out the fixture,
executes [a local composite action](assert-jog/action.yml) and reads its exported
runner name in the next step. The service charges two synthetic free minutes,
refuses a second launch with the allowance exhausted, then reopens the store
and replays completion. Use `--jog --fault missing-jit`, `--jog --fault wrong-provider`
or `--jog --fault skip-job` separately. Each must exit unsuccessfully.
The GitHub API, provider and entitlement are local fixtures. This consumes no
Jog credits and provides no live GitHub or vendor attestation.

This lane runs the shipped `createRelayHost` (the relay core, its durable
webhook inbox, the shared HTTP handler and `createRelayService`), its HTTP
readiness endpoint, automatic outbox/reconciliation worker, signed webhook
intake, durable SQLite reservations, provider dispatch, RS256 OIDC verifier against a locally
served JWKS, JIT registration, shipped `runHostProcess`, and actual act execution.
A strict local GitHub/provider boundary supplies the remote account API. It never
uses live credentials or treats mocked dispatch alone as executed work. New jobs
are dispatched by the service background tick; the harness does not manually
call `dispatchPending` or `reconcile`.

Each queued job owns one provider host and one JIT configuration. The launcher
validates that configuration against the dispatch's lease, provider, local host
execution ID, original job ID, runner name and workflow digest before starting
act. The unchanged `workflow.yml` contains exactly one `runs-on: hobo` job; its
shell step emits those same identities into a unique completion marker. The
harness refuses missing JIT, a mismatched host label, a skipped original job or
an unexpected marker. It does not run a separate multi-job graph under one lease.

All 27 executions share one relay and durable ledger. Each of the 24 hosted
provider adapters and GitHub consumes two free minutes. The next job bills the
cheapest provider (WarpBuild), whose budget then forces a fallback to Depot.
The exhausted account refuses the next job without dispatch or launch.
The configuration is stored and so validated: a
Kubernetes bridge host must name the `gh-actions` backend, and then ranks
GitHub-hosted runners behind it, so it is not part of this free-first scenario.
A signed delivery is acknowledged as `accepted` once it is in the inbox; the
harness then waits for the worker tick to reserve, dispatch or settle it. Completion is signed, host shutdown and runner
cleanup are checked. The service drains accepted HTTP/worker activity and closes
its own database, then a new service reopens it. All 27 signed completions
are replayed over the restarted HTTP service, where the inbox recognises each
signed body as a `duplicate`, while its
worker revisits pending budget-denied demand. Two clean service drains and no
duplicate dispatch or billing are required. Meter timestamps and provider accounts are local
fixtures; actual vendor free allowances and invoices are not inferred.

The evidence directory retains the workflow copy, per-job identity markers,
relay database, `service-events.json` and `report.json` (including worker, restart
and drain counts). All 27 jobs use native act execution on the
local machine. Provider routing and execution linkage are proved; compatibility
of nested runners on vendor-hosted machines and live GitHub queue consumption
require live acceptance.

The exported `runAcceptance({ actBinary, evidenceDirectory, fault })` supports
negative controls `missing-jit`, `wrong-provider` and `skip-job`; each must reject,
never pass as skipped. Unit evidence gates run in `test/acceptance.test.ts`.

## Live repository readiness

Check the GitHub App's access to a trusted private canary repository. Supply
the HTTPS origin of the Node bridge that serves the account.

```sh
hobo ci verify-runner --permissions-only --relay "$BRIDGE_ORIGIN" --repo acme/app --json
```

This only checks visibility. After the canary finishes, use
[the execution verifier](../../../../../../apps/cli/CI.md#verify-a-completed-bridge-run)
to match the original job to the lease, host and runner removal. The local acceptance script uses only the simulator.

For the first JIT-only check, the reviewed manual acceptance workflow supports
`jit_only=true`. It avoids checkout, external actions and artifacts so it can
establish runner registration and a shell step before testing larger transfers.
After the App installation is bound, provision a current Sandbox offer and
account policy, enable the isolated host, and connect the repository with the
universal shared-label acknowledgment described in [onboarding](../ONBOARDING.md).
Dispatch the reviewed branch through the GitHub App with `jit_only=true`.

Correlate the GitHub run and runner name with the relay lease, then verify both
Sandbox sessions stopped and usage was settled. A passing shell step alone does
not prove provider selection, cleanup or billing, and this mode does not test
checkout or artifacts. The default dispatch runs the full acceptance recipe.

For live execution, install the relay and trusted host workflow first, then use
the existing `.github/workflows/hobo-ci-acceptance.yml` in this repository. Its
reviewed source is `../templates/hobo-ci-smoke.yml`: the two agree on every job,
runner, permission and step, and the template differs only in omitting the relay
action's release label, which the source policy forbids on newly added lines.
`pnpm run actions:lint` refuses an edit to the workflow until its new SHA-256 is
in `acceptanceDigest` in `scripts/checks/lint-actions.ts`.
The local `acceptance/workflow.yml` belongs only to act and must not replace that
manual GitHub recipe. After GitHub discovers the manual workflow on the default
branch, it can be dispatched for the selected branch.

The `smoke` job asks for the fleet's own label, because a hosted machine cannot
pass it. It accepts a `hobo-<lease UUID>` runner or a scale-set pod
(`hobo-trunk-runner-*`, `hobo-runner-*`). `dagger_acceptance=true` adds
`dagger-native`, which needs a container engine rather than the fleet: it goes
through RelayRunner and installs mise's tools, the workspace dependencies and
the checksum-pinned Dagger CLI (1.0.0, the version `@hobo/ci-dagger` is tested
with) itself.

The manual recipe checks the actual self-hosted runner,
repository, ref and checked-out SHA, then uploads that evidence. Verify that the
original GitHub job completed on that runner and correlate its lease, provider
host completion, cleanup and settlement in the relay; a successful provider host
workflow alone does not establish original-job completion.
