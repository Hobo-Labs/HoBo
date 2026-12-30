---
type: CI Runbook
title: "Operate a read-only CI agent pilot"
description: "Rehearse access denial, set budgets, change the configuration or provider, prepare telemetry, diagnose errors and remove a pilot without granting write access."
tags: [hobo, ci, agents, monitoring, runbook]
---

# Operate a read-only CI agent pilot

Start with one disposable tenant, one test repository and one approved Camp.
Keep publication, merge, deployment and remediation disabled. A HoBo session,
a GitHub installation and a model entitlement are separate grants. Validate
each independently. Stop if you cannot identify the tenant or billing route.

## Rehearse without credentials

From a trusted checkout with [development tools](../development/mise.md)
and locked dependencies installed, run these checks from the repository root.
They use local fixtures. No provider account or running relay is needed.

```sh
pnpm exec turbo run build --filter=@hobo/mcp --filter=@hobo/ci-agent --filter=@hobo/cd-core
pnpm --dir apps/mcp exec vitest run test/monitoring.test.ts
pnpm --dir packages/internal/providers/ci/queue-agent exec vitest run test/harness-registry.test.ts
pnpm --dir packages/internal/cd/core exec vitest run test/telemetry/observer.test.ts
```

Require all three suites to pass. They exercise revoked reads, fresh harness
sessions and recovery after worker replacement. A skipped or empty suite
leaves that check open. Save the revision, exit status and test counts.

Next, run the [local handoff rehearsal](agent-rehearsal.md) to construct
the test grants, revoke access, swap scripted providers and verify zero
publication. Stop here for an offline walkthrough. The remaining steps
require a separately provisioned test tenant.

Run the [agent access and retention checks](agent-retention.md) before retiring tenant evidence.
Run the [worker recovery drill](agent-recovery.md) before replacing an enrolled worker.
Use the [capacity guide](agent-capacity.md) to size a host and plan load shedding.

## Connect the test tenant

**Connecting a repository changes runner access**, even when the agent only observes.
Prefer an existing, approved connection. Before adding one, review the
[shared runner policy](../../packages/internal/providers/ci/gh-actions/ONBOARDING.md#public-repositories-and-pull-requests).
Even in a private repository, GitHub can assign any matching job to an
online runner, including fork pull requests and jobs using default labels.
If that scope or the runner budget is unapproved, stay with the offline
rehearsal. Do not connect a repository to try a read.

1. **Operator.** Use a separate OS identity, private state directory and
   installation limited to the disposable test repository. In that checkout,
   confirm the Git remote and set `TEST_RELAY` to the approved HTTPS origin.
   Require HTTP 200 from `/readyz` and configured owner login. If only
   `/healthz` succeeds, follow [relay recovery](#recover-access-without-repeating-a-write).
   Record which connections, grants and runners predate the pilot.
2. **Installation owner.** GitHub device sign-in requires the personal
   installation owner or an active administrator of the organization. Run
   the command yourself and complete MFA in your own browser.
   Use the link and code printed to stderr. Keep that stream private. Never
   forward codes, store coordinates, credentials or callback URLs.
   A developer with a monitoring grant should use the
   [scoped read](#discover-tools-and-recover-a-denied-read) instead.

   ```sh
   HOBO_SESSION_MODE=required hobo ci status --relay "${TEST_RELAY:?set the approved test origin}" --json
   ```

   Verify the origin, account and repository. A local fleet report alone
   cannot confirm the connection. If `connected` is true, require `isolated`
   and the approved installation ID. Stop on any mismatch. Skip enrollment
   for an existing, verified connection.
3. **New connection only.** A disconnected repository has no installation
   ID in the status response. With approval for all matching jobs, check the
   App installation and repository access in GitHub against the relay account.
   Set `TEST_INSTALLATION_ID` to the verified numeric installation ID, which
   differs from the App ID. The consent prompt shows the account, origin
   and repository. Check all three before accepting.

   ```sh
   hobo ci connect --relay "${TEST_RELAY:?set the approved test origin}" \
     --installation-id "${TEST_INSTALLATION_ID:?set the approved installation ID}"
   ```

   Stop after the connection step of [CI setup](setup-guide.md). Leave
   workflow labels unchanged. Repeat the status read and verify the
   installation ID. Each explicit relay command can prompt again because
   device approval lasts for that process. Keep the command running during
   approval. HoBo resumes it once and prints the final JSON on stdout for
   `--json`.
4. **Unattended host.** Device approval needs an interactive owner. For a
   worker, configure a verified OIDC profile or supported project store with
   workload identity. Keep required mode enabled in the managed launcher
   and enforce grants on the server. An explicit `--relay` selects the
   interactive sign-in path even with a local profile. See
   [command sessions](../../apps/cli/README.md#command-session-enforcement).

## Discover tools and recover a denied read

Use the [scoped monitoring host](../../apps/mcp/README.md#scoped-monitoring).
The operator binds a verified identity, absolute workspace, Camp and current
grant version through `restrictMonitoring`. Give the test principal only the
`ci-reader` profile with `hobo:mcp / tool:ci / call`.

1. **External agent.** Initialize the authenticated MCP connection and request
   `tools/list`. The host should use `listTools(auth)`. Expect only `ci` on
   this profile. Stop on unexpected tools. A static catalog cannot prove access.
2. Send `tools/call` with parameters `{"name":"ci","arguments":{"args":["status"]}}`.
   Leave tenant, path and Camp to the host. Verify the scoped result. On
   `MCP_OWNER_APPROVAL_PENDING`, wait for the owner and repeat only that read.
3. **Operator.** Revoke the test grant version. Verify discovery is empty
   and the same read returns `denied`. Check the deny decision in the audit
   sink. If the read still succeeds, disconnect the host and escalate.
4. Verify the subject, tenant, delegation, workspace and Camp. Issue a fresh
   grant with the same narrow scope, reconnect and repeat discovery and
   status. Never retry under the local operator's identity.

## Set budget limits

Agree the limits before the first turn. `observe` still calls the configured
engines to resolve conflicts locally, so it uses tokens and can incur charges.

1. Set the `budget` fields of the `agent` block in `.hobo/ci.json`. The
   [policy table](../../packages/internal/providers/ci/queue-agent/README.md#configure-it)
   lists each field and its default. `maxTokensPerDay` covers all repositories
   that share one agent journal and resets at midnight UTC.
2. Cap the same five fields in the host's
   [`queueProfile`](../../packages/internal/providers/ci/queue-agent/README.md#host-managed-inference).
   A project budget above that ceiling stops startup.
3. Set a hard spend limit at each model provider. The agent counts tokens,
   not money, and receives reported usage only after inference.
4. Limit hosted runners separately with `spendLimitUsd` or
   `minutesLimitPercent` in the
   [runner order](../../packages/internal/ci/core/RUNNER-ORDER.md#the-walk).
   These steer routing and do not enforce billing. A limited step with no
   usage measurement is skipped.

When the daily limit would be exceeded, the agent makes no engine call and
records `ci.agent.BudgetExhausted` in its journal once per repository and day.
Queue planning continues. Raise a limit only with the budget owner's approval,
through the configuration change below.

## Change or revert the configuration

The agent reads its configuration only at startup. Change one thing at a time.

1. **Save the way back.** Record the approved `.hobo/ci.json` revision, the
   installed HoBo version and the host's engine ports. Note the state
   directory, which holds the journal and clones.
2. **Drain.** Pause automatic restarts at the supervisor, then send SIGTERM. Wait for `agent.stopped` from the standalone
   daemon, or `service.drained` and exit code zero from a relay host.
   After `service.drain_timeout` a pass may still own the journal. Confirm the
   process is gone and no replacement has started before continuing.
3. **Apply.** Change the project file and the host's `trustedConfig` together.
   A host that supplies `trustedConfig` refuses to start when they differ. A
   host without it accepts the project file as it is, so confirm the binding
   first. Every host refuses unknown fields.
4. **Restart** with the same state directory. Require an `agent.pass` entry
   with `failures` at 0. That alone does not prove the engine works. Open a
   controlled conflict and require a validated result with measured usage.
   The journal keeps an earlier failure or abstention until the pull request
   head, the base, the engine list or the `resolution` policy changes. A new
   key or a larger budget does not retry it.
5. **Revert** by draining again and restoring the saved file and engine ports
   together. To run without the agent, start the relay with
   `hobo ci serve --no-agent` or remove the `agent` block. Deterministic CI
   continues either way.

To downgrade HoBo, drain first and copy the state directory. Restore the
earlier version with the configuration saved for it, because an earlier
version refuses fields it does not know. For monitoring, revoke the observer
grant and remove the journal projections first. Then restore the
[MCP server and its clients](../../apps/mcp/README.md#inspect-an-agent-run)
together. If the earlier version cannot read the journal, keep writes off and
follow [worker recovery](agent-recovery.md).

If the worker uses a [durable allowance](../../packages/internal/runtime/core/README.md#keep-an-allowance-across-local-worker-restarts),
retain its latest database and outstanding reservations. Leave admission off
when the older worker cannot reopen that window. Never restore earlier
counters or switch to an in-memory allowance to get past a failed reopen.

## Replace a provider

Stop new turns, drain the agent and save the approved configuration revision
and journal. Leave deterministic CI running. Follow the
[queue engine contract](../../packages/internal/providers/ci/queue-agent/README.md).
Set the host's `agent.mode` to `observe`, approve one engine and remove fallback
routes. Bind the reviewed configuration through `trustedConfig`. Check
`authorizeEngine` before resolving credentials and supply the corresponding
`harnessRunner` from a dedicated registry. A repository cannot approve itself.

Revoke the previous grant and confirm its next turn is denied. Check the
replacement's version, account, host, data scope, billing and limits before
issuing a new grant. Use only owner-managed credential references where
supported. Never forward a personal login to a shared worker. No subscription
coverage is implied. Run one controlled observation with a known fixture on
the restricted host. Require the expected engine, validated result, measured
usage and zero GitHub writes. An idle queue proves no inference. On failure,
drain and restore the prior configuration with a freshly verified grant, or
leave inference off.

## Prepare telemetry

Complete these steps before the incident drill. Without them the monitoring
tools stay hidden or their evidence stays unknown.

1. Grant each `tool:monitoring-*` name individually. A source without an
   installed reader does not appear in discovery.
2. Set `OTEL_EXPORTER_OTLP_ENDPOINT` on the HoBo CD host to export its metrics
   as OTLP/HTTP JSON. By default nothing is exported. A failed export never
   fails a delivery.
3. Run an independent probe and alert receiver that keep working when
   inference or the collector is down. Alert there on missing or stale CD
   metrics. `CdTelemetryExportFailing` travels through the same exporter, so
   it cannot report a full outage. For repairs follow the
   [telemetry runbook](../runbooks/cd/telemetry.md).
4. Immediately before each investigation, including the drill, bind one
   projection set for each service, environment and Camp as described in
   [service monitoring sources](../../apps/mcp/README.md#service-monitoring-sources).
   Use a trusted UTC clock and a closed window of at most five minutes that
   ended within the last minute. The binding expires when that minute passes,
   so a later investigation needs a new grant and a fresh window.
5. Read one `monitoring-health` page at once and check its observation time.
   An empty page means no matching observations, not a healthy service.

## Opt in to HoBo CD

HoBo CD is optional. The CI agent, its budgets and the CI read tools work
without it. Release reads through `cd` need a delivery host.

1. Read [HoBo CD](../../apps/cli/CD.md). For the simulation, use a clean
   disposable home and empty directory with no project store locator, Yard
   configuration or inherited CD settings. Set only the approved test origin
   for this example. The installation owner signs in at that origin.
   **`--relay` selects the login service.** A configured PostgreSQL journal,
   owner store fleet or shared artifact store can still be selected with
   `--simulate`. Verify isolation before running. The expected result,
   `data.simulated` set to true, cannot establish which stores opened.

   ```sh
   hobo cd status --simulate --relay "${TEST_RELAY:?set the approved test origin}" --json
   ```

2. For a separately approved release, choose the journal, artifact store and
   Camps. Configure the owner entries and operator grants for the
   [authenticated release host](../../apps/cli/CD.md#starting-an-authenticated-release-host).
   Then set `HOBO_CD_RELEASE_HOST=enabled` and run `hobo serve cd`. Without
   that setting the server mounts no release actions.
3. To opt out, remove the operator grants, stop the host and unset
   `HOBO_CD_RELEASE_HOST`. Any other value refuses startup. Keep the journal
   for its retention period.

A real delivery needs separate approval. This pilot only reads releases.

## Drill an incident and remove the pilot

1. Replay the observer suite above. Compare the baseline and candidate for
   the same tenant, region and release pair. Follow the evidence references
   from alert to promotion. Missing data stays unknown. Require sustained clean
   evidence and one recovery verification request across worker restart.
2. For a test deployment, grant a separate `sre` principal `tool:cd`.
   Discover `cd` and read `{"args":["status"]}` then
   `{"args":["logs"]}` for counts. For timestamps and evidence digests,
   the in-process host needs a separate `tool:monitoring-releases` grant and
   an installed projection. For [remote reads](../../apps/mcp/README.md#workload-enrollment-for-remote-reads),
   issue just `tool:cd` to the workload, bind the approved sources on the
   monitoring host and restrict the profile. Use a monitoring audience that
   no delivery server accepts.
   Read `monitoring-releases` with empty arguments, then pass each returned
   cursor as the only entry in `args` until `complete` is true. Treat unavailable
   or incomplete evidence as unknown. Keep probes running if inference fails.
   Escalate a regression to delivery operations. Monitoring grants no rollback.
3. **Fence.** Pause pilot dispatch and automatic restarts at the supervisor.
   Revoke the worker enrollment and publication grant at the authority. For
   outbound workers call `setWrites(false)` and check the old publication
   guard returns false. A stopped process alone cannot fence a stale claim.
4. **Drain.** For the [queue daemon](../../packages/internal/providers/ci/queue-agent/src/daemon-main.ts)
   use the supervisor to send SIGTERM to the verified pilot process. Wait
   for `agent.stopped`, exit code zero and no replacement process. For an
   [outbound worker](../../packages/internal/runtime/core/src/agent-outbound.ts)
   await `stop()` and verify `status().stopped` and zero active work. If drain
   stalls, maintain the fence, escalate and reconcile the journal against
   destination receipts before any replay.
5. **Disconnect.** Revoke the pilot's provider and monitoring grants. Repeat
   the denied read. For a connection added by this pilot, have relay operations
   stop new assignments and verify that all leases have drained and no pilot
   runner is online. Revocation or cancellation alone can leave a runner
   available until its timeout. Reconcile actual assignments and usage before
   removing test repository access from the App. Uninstall only a dedicated
   test installation. Verify the removal in GitHub and confirm the connection
   is inactive with relay operations. Preserve pre-existing connections.
6. Revoke pilot tokens at the issuer, remove temporary profiles and keep audit
   evidence for its retention period. Follow [CI removal](remove.md) only for
   resources added by the pilot.

Scheduled evidence has its own journal. Before you delete it, follow
[journal maintenance](../../packages/internal/providers/ci/queue-agent/README.md#maintain-an-offline-evidence-journal)
to check legal holds, then export, expire or erase each connection.

## Recover access without repeating a write

Read the last result before trying again. With `--json`, a refused session
returns `HOBO_SESSION_REQUIRED` and may include a more specific `reason`.
Repeat only a read while investigating. Reconcile an interrupted write with
its original receipt before considering another attempt.

- **Relay in setup.** Have relay operations compare the served commit and
  loaded binding with the approved deployment. An unavailable setting can
  mean the running version never contacted the vault. Follow
  [relay recovery](../../apps/relay/CONFIG-SERVICE.md#recovering-an-unconfigured-relay)
  before changing entries.
- **Store access.** Reuse the [owner store session](../../apps/cli/README.md#owner-store-session-over-mcp)
  for the intended project and scope. On `HOBO_CI_SECRET_STORE_SESSION_REQUIRED`,
  run `doctor` through the same owner MCP session and checkout used for
  `choose_secret_store`. Inspect `ownerStoreSessions.ci.established` or, for
  CD, `ownerStoreSessions.cd.established`. A separate shell cannot report
  those live connections. A monitoring grant cannot inspect them either.
  If disconnected, check for pending writes before using the private store
  picker. HoBo tries eligible shared access first. Respect any explicit
  separation of stores or accounts.
- **Unconfirmed save.** On `receipt-missing` or
  `HOBO_OWNER_STORE_RECEIPT_MISSING`, keep the sign-in and pending operation.
  Signing in again cannot prove the save. Do not delete the marker, replay
  the write or rotate keys based on this result. If the receipt cannot be
  recovered, relay operations can check for an [independent authorized reader](../../apps/cli/README.md#deliver-when-the-original-receipt-is-unavailable).
  Delivery needs separate approval. After promotion, **Recheck MCP** repeats
  the read-only verification without deploying again.

## Diagnose a symptom

Use the [CI error catalog](errors.md) for command-specific guidance.

| Symptom | Code or event | First step | Escalate to |
| --- | --- | --- | --- |
| Sign-in expired | `HOBO_RELAY_LOGIN_EXPIRED` | The interactive command replaces an expired code once. After it exits, start a fresh read | Relay operations |
| Owner declined sign-in | `HOBO_RELAY_LOGIN_DENIED` | Respect the decision. Stop the pending task | Identity operations |
| Device flow unavailable | `HOBO_RELAY_LOGIN_DEVICE_FLOW` | Ask the App owner to check **Enable Device Flow** under **Identifying and authorizing users** | Identity operations |
| Wrong person approved the sign-in | `HOBO_RELAY_LOGIN_NOT_OWNER` | Have the installation owner or active organization administrator run the read | Identity operations |
| Relay does not answer | `HOBO_RELAY_LOGIN_UNREACHABLE`, [`HOBO_CI_RELAY_ERROR`](errors.md#hobo_ci_relay_error) | Check the `--relay` origin and its `/readyz` | Relay operations |
| Relay owner login unavailable | `HOBO_RELAY_LOGIN_NOT_CONFIGURED` | Check the relay account and its App installation with [relay recovery](#recover-access-without-repeating-a-write) | Relay operations |
| App installation missing | [`HOBO_CI_INSTALL_REQUIRED`](errors.md#hobo_ci_install_required) | Check the account and install the App only on the approved test repository | Relay operations |
| CI account credential is missing | [`HOBO_CI_ACCOUNT_CREDENTIAL_UNAVAILABLE`](errors.md#hobo_ci_account_credential_unavailable) | Check the [existing store session and pending writes](#recover-access-without-repeating-a-write) | Relay operations |
| Repository is linked to another account or installation | [`HOBO_CI_ACCOUNT_MISMATCH`](errors.md#hobo_ci_account_mismatch), [`HOBO_CI_INSTALLATION_MISMATCH`](errors.md#hobo_ci_installation_mismatch) | Read `hobo ci status --relay <origin> --repo <owner/name> --json`, which ignores the saved link, and compare it with the approved scope. Do not relink to clear the error | Relay operations |
| Relay's `/mcp` refuses a read | [`HOBO_CI_MCP_AUTH_REQUIRED`](errors.md#hobo_ci_mcp_auth_required), [`HOBO_CI_MCP_SCOPE_REQUIRED`](errors.md#hobo_ci_mcp_scope_required) | Check that the account token is sent and has `policy:read` | Relay operations |
| Monitoring tool is denied | `MCP_SCOPE_DENIED` | Compare the grant, version and Camp. Reissue only the same scope | Relay operations |
| Monitoring read is waiting or throttled | `MCP_OWNER_APPROVAL_PENDING`, `MCP_RATE_LIMITED` | Wait for the owner or the read allowance, then repeat that read | Relay operations |
| Monitoring evidence is missing | `MCP_OBSERVATION_UNAVAILABLE`, `MCP_INVALID_PROJECTION`, `MCP_CURSOR_INVALID` | Treat the state as unknown. Restart the query, renew an expired window, then check the reader | SRE |
| No runner takes the job | [`HOBO_CI_NO_RUNNER`](errors.md#hobo_ci_no_runner), [`HOBO_CI_RUNNER_ORDER_INVALID`](errors.md#hobo_ci_runner_order_invalid) | Preview with the job's own labels and measured usage, such as `hobo ci route --github ubuntu-24.04 --facts facts.json --json`. Without `--facts` no limit is measured | CI engineering |
| Agent does not start, credential not read | `reads owner://… only from the owner's secret store` | Start it from a host that supplies the `ownerStore` binding or a `credentials` resolver | CI engineering |
| Agent does not start, configuration refused | `configuration differs from trusted host profile`, `invalid CI agent configuration` | Compare the project file with `trustedConfig` | CI engineering |
| Agent does not start, host profile refused | `Restore the exact owner-approved CI agent configuration`, `Reduce the approved queue budget to the host limits`, `Approve the full queue engine chain including each fallback` | Correct the project file to fit the approved `queueProfile`. Widen the profile only with the owner's approval | CI engineering |
| Relay host with an agent does not start | `HoBo CI service could not start` | This entry prints no cause. Check the three rows above, the App settings and the state directory | Relay operations |
| Agent starts but resolves nothing | `agent.engine_failed` with a reason and HTTP status, `ci.agent.BudgetExhausted` | Check the key for 401, the provider account for 402, or the daily limit | CI engineering |
| Agent only suggests in `apply` mode | `ci.agent.ApplyWithheld` | Confirm the base branch requires a named status check | CI engineering |
| Release host does not start | `cd-operator-host-refused` | Check the owner session, grants, HTTPS identity and release bindings | Delivery operations |

## Route support

The following assignments and response targets are proposals for pilot
ratification. Before enrollment, record named primary and backup responders,
dashboard links, escalation contacts and approval dates in the tenant register.

| Symptom | Primary and dashboard owner | Backup | Evidence to inspect |
| --- | --- | --- | --- |
| Login or setup failure | Relay operations | Identity operations | Readiness and session denials |
| Unexpected inference or publication | CI engineering | Relay operations | Queue journal, grants and [CI health](health-monitor.md) |
| Regression or missing telemetry | SRE | Delivery operations | Probe freshness and incident receipts |
| Suspected disclosure | Security response | Security duty manager | Redacted audit references |

CI engineering owns this runbook. For suspected disclosure or an unauthorized
write, isolate immediately and page the primary. Target acknowledgment within
15 minutes and page the backup at that deadline. For other failures target
one business day, then escalate to the backup. Only the designated incident
communications lead should issue external updates after security review.
Use [private reporting](../../SECURITY.md) for sensitive findings and
[support](../../SUPPORT.md) for general questions. Provide UTC times,
revision, impact and redacted error codes in plain text.
