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

1. **Operator.** Use a separate OS identity, private state directory and
   installation limited to the test repository. Set `TEST_RELAY` to the approved
   HTTPS test origin. Verify its `/readyz` returns 200 and owner login is
   configured. A healthy `/healthz` alone is insufficient. Use the owner's
   private store prompt for `choose_secret_store` with the test checkout as
   `cwd`. Keep credentials,
   store coordinates and approval codes out of chat, shell history and reports.
   For the connection step of [CI setup](setup-guide.md), select the test relay
   explicitly. Stop after connection.

   ```sh
   hobo ci connect --relay "${TEST_RELAY:?set the approved test origin}"
   ```

2. **Developer.** Obtain the same test origin from the operator. Set
   `TEST_RELAY` in your shell and run this read from the connected checkout.

   ```sh
   HOBO_SESSION_MODE=required hobo ci status --relay "${TEST_RELAY:?set the approved test origin}" --json
   ```

   Complete GitHub approval and MFA in your own browser when prompted.
   Keep the terminal open. The process resumes once, writes the result to
   stdout and releases its relay session on exit. Use the private stderr
   text link and code with a keyboard or screen reader. If expired, start a
   fresh read. Confirm the expected repository and installation before proceeding.
3. **Unattended host.** CI cannot wait for device approval. Provision a
   verified OIDC profile or supported project store with workload identity.
   Keep required mode enabled in the managed launcher and enforce grants on
   the server too. For `HOBO_CI_SECRET_STORE_SESSION_REQUIRED`, have the owner
   reconnect the intended store in the same workspace. See
   [command sessions](../../apps/cli/README.md#command-session-enforcement)
   and [CI errors](errors.md).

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

1. Read [HoBo CD](../../apps/cli/CD.md) and choose the journal, artifact store
   and Camps. Preview with `--simulate`, which labels its results and
   still asks for sign-in:

   ```sh
   hobo cd status --simulate --json
   ```

2. To allow release actions, configure the owner entries and operator grants for the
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
   request a separate `tool:monitoring-releases` grant and installed projection.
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
5. **Disconnect.** Revoke provider and monitoring grants. Repeat the denied
   read. Remove the test repository from the GitHub App installation, or
   uninstall an installation dedicated to that test. Verify the installation
   no longer lists the repository and have relay operations confirm the
   connection is inactive. Revoke reusable tokens at the issuer and remove
   temporary profiles. Preserve approved audit evidence through its retention
   period. A connection-only pilot has no workflow labels to restore, machines
   to detach or adopted runners to release. Leave existing repository settings
   intact. Use [CI removal](remove.md) only for resources actually added.

Scheduled evidence has its own journal. Before you delete it, follow
[journal maintenance](../../packages/internal/providers/ci/queue-agent/README.md#maintain-an-offline-evidence-journal)
to check legal holds, then export, expire or erase each connection.

## Diagnose a symptom

Run the failing command again with `--json` and read `code`. For a failed
sign-in, `code` is `HOBO_SESSION_REQUIRED` and `reason` names the cause. MCP
tools return the same kind of code. The [CI error catalog](errors.md) lists
every `HOBO_CI_*` message.

| Symptom | Code or event | First step | Escalate to |
| --- | --- | --- | --- |
| Sign-in expired or was declined | `HOBO_RELAY_LOGIN_EXPIRED`, `HOBO_RELAY_LOGIN_DENIED` | Start a fresh read and approve the new code | Relay operations |
| Wrong person approved the sign-in | `HOBO_RELAY_LOGIN_NOT_OWNER` | Sign in as an administrator of the App installation | Identity operations |
| Relay does not answer | `HOBO_RELAY_LOGIN_UNREACHABLE`, [`HOBO_CI_RELAY_ERROR`](errors.md#hobo_ci_relay_error) | Check the `--relay` origin and its `/readyz` | Relay operations |
| Relay setup is incomplete | `HOBO_RELAY_LOGIN_NOT_CONFIGURED`, [`HOBO_CI_INSTALL_REQUIRED`](errors.md#hobo_ci_install_required) | Finish the GitHub App installation, then retry | Relay operations |
| CI account credential is missing | [`HOBO_CI_ACCOUNT_CREDENTIAL_UNAVAILABLE`](errors.md#hobo_ci_account_credential_unavailable) | Have the owner reconnect the store with `choose_secret_store` | Relay operations |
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
