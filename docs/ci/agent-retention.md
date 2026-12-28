---
type: CI Runbook
title: "Check agent access and retire tenant evidence"
description: "Run the offline denial checks, distinguish expiry from deletion and verify a restored journal before reopening it."
tags: [hobo, ci, agents, retention, runbook]
---

# Check agent access and retire tenant evidence

Use a trusted checkout with [Node and pnpm](../development/mise.md) and the
locked dependencies installed. The checks use temporary homes, local services
and fixture data. They require no tenant credentials or live relay. Run from
the repository root.

```sh
git rev-parse HEAD
pnpm exec turbo run build --filter=@hobo/cli --filter=@hobo/cd-vercel --concurrency=2
node --test scripts/test/agent-denials.test.ts
node scripts/checks/agent-denials.mts
```

Require exit code zero and a JSON report with `passed` true and `unhandled`
zero. Save the revision with the report. It contains fixed area names, counts
and verdicts. The [runner](../../scripts/checks/agent-denials.mts) requires
every named case exactly once in its suite. A missing file, failed hook,
skipped test or unhandled error blocks the check. For a failed area, find its
file in the runner and execute `pnpm exec vitest run <file>` from the root.
Keep the detailed test output private. If a test moved, check the new
assertions before updating the selection.

The TypeScript tests exercise hostile source and telemetry text, caller
identity, changes to grants, expired approvals, interrupted streams, budgets,
provider selection and redaction. They also replay the lifecycle of each
store below in separate fixtures. The runtime suite round-trips Protobuf
tasks through the generated CUE parser. Relay setup uses the existing
Infisical Pact fixture. Treat these checks as offline regression evidence.
A tenant restore and verification of every backup require a separate drill.

## Inventory the copies

Record the tenant, repository and installation, Camp, store owner, copies,
approved deadlines and any hold outside the stores being restored. For a
hold, record its authority, scope, review date and release decision. Stop
if the hold status or the permission to process a copy is unknown.

| Store | What expires | What the operator checks |
| --- | --- | --- |
| [CI evidence journal](../../packages/internal/providers/ci/queue-agent/README.md#maintain-an-offline-evidence-journal) | On `expire`, acknowledged deliveries older than seven days and completed review receipts and thread checkpoints at thirty days | Pending deliveries, active tracking and cursors remain until `erase`. Mutation receipts and owner exceptions have a separate policy. |
| [Task history and operation receipts](../../packages/internal/runtime/core/README.md) | Tenant policy sets the deadline for separately encrypted evidence. Receipts must cover retries and restores. | Retire evidence keys when permitted. Compact closed streams only after every consumer acknowledges the final checkpoint and an archive is verified. Preserve independent high-water marks. |
| [MCP grant audit](../../apps/mcp/core/audit-window.ts) | Up to 250 decisions for fifteen minutes, visible only to the current grant | Revoke the grant and check the old cursor is refused. [Server audit records and exports](../../apps/mcp/README.md#switch-or-roll-back-a-monitoring-profile) outlive the grant view. Apply the sink's own retention policy. |
| [CD trace and log investigation](../../packages/internal/cd/core/src/telemetry/investigation.ts) | Up to 256 in-memory metadata rows for fifteen minutes, pruned on reads and writes | Clear the investigation and check that the old interval returns no samples. Verify collectors and exported telemetry separately. |
| [Relay configuration cache](../../apps/relay/platform/relay-runtime-config.ts) | The default refresh interval is one minute. A failed refresh can reuse the previous copy. The Bitwarden OIDC loader skips this cache. | Revoke access at the authority and invalidate the loader. Confirm a fresh denied read. Waiting a minute cannot prove revocation. |
| Database write-ahead logs, snapshots, replicas, earlier exports and backups | Each copy follows its approved storage policy and holds | Obtain deletion or key retirement evidence from the store owner. Keep inaccessible or unresolved copies recorded and offline. |

## Verify retirement and restore

1. [Stop dispatch and revoke the grants](agent-operations.md). Reconcile
   uncertain publications and deployment receipts before erasing evidence.
   Keep the deletion register independent of the snapshot.
2. With the scheduler offline, use the trusted host's journal maintenance
   API for each exact connection. Export bounded metadata and compare counts
   with an unaffected tenant. Check permission and hold status for each
   operation. Use `expire` for routine cleanup or `erase` for an approved
   connection removal. A policy change before commit rolls the operation back.
3. Repeat the export. After erasure, deliveries, active records, cursors,
   reviews and threads must all be zero for that connection. Verify the
   unaffected tenant's counts match the baseline. SQL deletion alone leaves
   other copies to reconcile.
4. [Restore in isolation](agent-recovery.md). Reapply every applicable
   deletion from the independent register and repeat the counts before
   admitting reads or writes. Reject old grants, compare journal heads and
   verify that replay sends no external actions. Keep the restore offline on
   any mismatch. Record outstanding holds and confirm disposal separately
   with each storage owner.
