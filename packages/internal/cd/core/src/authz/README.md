# `@hobo/cd-core/authz` — delivery authorization

Owner: WP19 (ADR-0182: D15, I10). Export: `@hobo/cd-core/authz`.

Every mutating `CdAction` is authorized before it changes anything. The
authorizer composes two packs through `@hobo/contracts`' `evaluatePolicyPack`
(the evaluator the Gatekeeper runs), most-restrictive-wins:

1. **CD baseline pack** (`createCdBaselinePack`, `hobo.cd/baseline@1.2.0`):
   exactly one rule per `CdAction` (`CD_ACTION_SPECS` is a
   `Record<CdAction, …>`, so a new frozen action is a compile error until it
   has a rule).
   - Agent principals, or any principal delegated by an agent, are
     **proposal-only** (`require-approval`) unless granted `cd:<action>` or
     `cd:*` (ADR-0094). `failover.propose` is itself a proposal, so an agent
     may make it without a grant.
   - **Separation of duties** (R14, I24): the principal holding one
     enrollment grant (`reconciler.approve-key` / `reconciler.accept`) for a
     reconciler is denied the other. A denied or proposal-only decision holds
     no grant.
2. **The Station's policy pack** (`policyPack`): any `@hobo/contracts` rules
   over `cd.<action>` requests. A pack `allow` never lifts a baseline
   `require-approval` or `deny`.

A session grant does not replace either pack. `authorizeSession` in
`@hobo/identity-core` decides whether an end user's session covers the action,
and its actor is then the principal the packs judge.
`test/authz/end-user-session.test.ts` runs a grant through both: an admitted
user can still be denied by the Station, an admitted agent still only
proposes, and a refused session records no decision.

## Architecture

- **Command → event.** `authorize(action, subject, ctx)` is the command. Its
  only effect is a recorded `policy.Decided` event (`AUTHZ_DECIDED_EVENT`,
  body `hobo.cd.authz-decision/v1`) on the governed resource's decision
  stream `AUTHZ_STREAMS.resource(kind, id)` in the event store. One stream
  per resource means one writer per resource and short histories.
- **Read side.** `decisions(resource)` is the projection over a decision
  stream; the separation-of-duties check reads the same projection. Streams
  are short, so no snapshot or materialized view is kept; the read store is
  the journal itself.
- **Parse, don't validate.** `parseAuthzDecision` is the only way a journal
  body becomes an `AuthzDecision` (a parsed, derived type); foreign or
  malformed `policy.Decided` bodies are ignored, never trusted.
- **Deterministic (I8).** The decision id is a hash of action, principal,
  resource, scrubbed subject, tenant and the injected `now`. The same
  request at the same instant is one decision (idempotency key = decision
  id, I12).
- **Secret-free (I9).** Subject members whose names look like secrets
  (`secret|token|password|credential|private`) are dropped before evaluation
  and recording; `redacted` lists their paths.

## Results

| Effect | Result |
|---|---|
| `allow`, `allow-degraded`, `warn`, `mutate` | `{ ok: true, value: { decisionId, proposalOnly: false } }` |
| `require-approval` | `{ ok: true, value: { decisionId, proposalOnly: true } }` — the caller records a proposal only |
| `deny` | refusal; `reasons[0].subject` is the recorded decision id |

## Failure modes (`AUTHZ_FAILURES`)

| Code | When | Remediation |
|---|---|---|
| `cd-authz-denied` | A pack rule denied. | Read the recorded decision; request the grant from the pack owner. |
| `separation-of-duties` | Same principal tried both enrollment grants. | A second operator grants the other half. |
| `cd-authz-policy-error` | A rule threw. Denied, recorded with a redacted cause. | Fix the rule. |
| `cd-authz-unrecorded` | The decision could not be read/recorded. Nothing changed. The message names the redacted cause. | Check event-store health; retry. |
| `cd-authz-unknown-action` | Not a frozen `CdAction`. | Use `CD_ACTIONS`. |
| `cd-authz-tenant-mismatch` | `ctx.tenant` ≠ the authorizer's tenant. | Route to that tenant's authorizer. |

## Release authority

`createReleaseAuthority` answers one reviewed step at a time and records each
answer as `release.AuthorizationDecided`. Only `AUTHORIZED` permits work. Three
reasons say that no answer exists:

| Reason | When | Retry |
|---|---|---|
| `AUTHORITY_UNAVAILABLE` | A dependency failed, a policy rule threw, or the policy decision could not be recorded. | Yes, once the dependency works. |
| `CANCELLED` | The caller cancelled the request before the check finished. | Yes, with a new request. |
| `AUDIT_UNAVAILABLE` | The decision could not be recorded. | Yes, once the event store works. |

`REVOKED` means that a check answered no: a role is missing, a policy denied the
action, or the approver lost their role. Do not retry it. Renew the authority
first.

`cause` holds the error's name, code and message after credential redaction, at
most 200 characters. `dispatch` returns `true` or `false` only for a real answer
and throws `AuthorityUnchecked` otherwise, so a caller cannot read a failure as
a refusal or as permission. `UncheckedReason` and `uncheckedDecision` are
exhaustive over the reasons: a new reason does not compile until it is
classified. `test/promotion/approval.test.ts` fails or cancels every dependency
call in turn and expects neither `REVOKED` nor `AUTHORIZED`.

## Metrics (through `TelemetrySink`)

- `hobo.cd.authz.decisions{action, effect, principal.kind}` counter.
- `hobo.cd.authz.refusals{action, reason}` counter.

A failing sink never fails a decision.

## Latency

[`test/authz/authorize.bench.ts`](../../test/authz/authorize.bench.ts) times
`authorize("promote", …)`, recording included, for an operator under the
permissive default pack. Each case makes 2,000 decisions in sequence, each on
its own Build, after 200 warmup decisions. The store is the durable SQLite one
from `@hobo/runtime-local`, in a temporary directory.

| Decisions already recorded for the Build | Mean | p99 |
| --- | --- | --- |
| 0 | 0.86–0.91 ms | 2.67–2.94 ms |
| 50 | 2.81–3.28 ms | 9.16–10.09 ms |

These are the ranges of three runs on 2026-12-23, in a shared 4-vCPU Intel
Xeon 2.10 GHz Linux container with 15 GB of memory, an ext4 disk and Node
24.22.2. They are local measurements, not production figures: no network store,
concurrent caller or Station load is included. `authorize` rereads the
resource's whole decision stream before it appends, so its cost grows with the
number of decisions already recorded for that resource.

```sh
cd packages/internal/cd/core
pnpm exec vitest bench --run --maxWorkers=1 --reporter=verbose test/authz/authorize.bench.ts
```

## Runbook

- **Agent actions keep landing as proposals.** Expected (ADR-0094). To let an
  agent act, add it to `agentGrants` (`{ "<agent id>": ["drift.remediate"] }`)
  in composition, scoped to the fewest actions; never grant `*` in prod.
- **`separation-of-duties` on enrollment.** The same operator approved the key
  and tried to accept the reconciler (or the reverse). Ask a second operator;
  do not disable `separateEnrollmentApprovers` outside single-operator dev.
- **`cd-authz-unrecorded` spike** (`hobo.cd.authz.refusals{reason=cd-authz-unrecorded}`).
  The event store is unavailable or contended; every mutation is refused until
  it recovers. Check store health (SQLite busy, Postgres reachability), then
  retry the refused commands; they are idempotent.
- **Audit a decision.** Take the decision id from the refusal's `subject` (or
  the caller's record), find the resource from the caller, and read
  `decisions({ kind, id })`: effect, reason, matched `policyIds`, pack id and
  version, and `inputHash` for replay.
