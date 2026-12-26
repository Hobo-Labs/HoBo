# @hobo/claims

The durable lifecycle for work that exists before anyone owns it.

An anonymous deployment is not a permanent resource plus a claim URL. It is a
**guest lease** with an expiry the provider decides, and a **claim bundle** that
may span several providers with independent deadlines. This package owns that
lifecycle. Provider packages implement strategy operations; they never carry
their own reducer.

## What is in here

- `types.ts` — `GuestLease`, `ClaimBundle`, `ClaimItem`, continuity grades, and
  the stable `ClaimError` codes.
- `events.ts` — the command and event families, plus `assertNoSecrets`, the
  guard that refuses to append an event carrying a claim URL, token, connection
  string, or key.
- `reducer.ts` — the pure reduction from state plus command to state plus
  events.
- `one-time-action.ts` — encrypted, session-bound, single-use storage for
  sensitive human actions such as a claim URL.
- `owned-one-time-action.ts` — the same storage bound to the owner principal
  that stored the action.

## Three independent state machines

A transition in one proves nothing about the others, and the reducer enforces
that separation:

```
Human HoBo session:  anonymous guest -> authenticated owner
Agent principal:     unregistered -> pre-claim -> human-bound | revoked
Infrastructure:      temporary/sponsored resource -> owner-controlled | expired
```

A human can own the infrastructure while the pre-claim agent is revoked. An
`auth.md` agent claim never completes an infrastructure claim.

## Invariants the reducer holds

- A provider redirect or a `success: true` response is not ownership. An item
  completes only after provider observation **and** independent verification.
- A bundle completes only when every required item completes and every mandatory
  rotation and bootstrap revocation has finished.
- The earliest deadline is derived from item deadlines, recomputed
  deterministically, never stored as an independent fact.
- Partial claims are explicit and repairable; they are never flattened into
  success or failure.
- A stale fence cannot complete a claim or migration after the lease moved.
- Migration cutover happens only after destination verification; source cleanup
  only after cutover and the configured rollback window.
- Settled states never leave. A completed, expired, failed or compensating item
  ignores later observations and ownership reports. An expired, destroyed or
  compensating deployment keeps its lifecycle when a late offer, reservation,
  provisioned subject or lease expiry arrives, so a redelivered command cannot
  revive it.

- Expiry takes effect at the earlier of `claimBy` and `expiresAt`, never before,
  and only for the lease the deployment holds. A lease with no known deadline
  ends only after every claim is owned or reported expired. Expiry always marks
  the lease `expired`, even when an owner keeps the deployment or compensation
  is running, and a redelivered expiry changes nothing.
- Expiry closes every open claim item, so ownership reported afterwards grants
  nothing. It emits one `GuestLeaseCleanupRequested` for each provisioned
  resource that may not belong to an owner. A resource provisioned after expiry
  or destruction gets its own request.
- Two facts keep a resource out of the cleanup: verified ownership, and the
  provider's latest report that it was claimed (`providerReportedClaim`), because
  a claimed resource may already sit in the owner's account. A failed
  verification leaves such an item in repair. A claim reported after the item
  expired also stops its cleanup, but grants no ownership and the item stays
  expired. Only the provider reporting it expired returns it to the cleanup.
  Until ownership is verified the host denies access, because the lease is
  `expired`.
- A recheck that fails before expiry withdraws verified ownership; one that
  fails afterwards does not. A host applies a due `ExpireGuestLease` before any
  later command, because `VerifyOwnership` carries no time of its own.
- `cleanupRequests(state)` lists the same requests with the lease's cleanup
  policy and due time. A request states what the disclosed policy allows; it is
  not evidence that a provider removed anything.
- A deployment has one lease. Reserving it again only takes an earlier deadline,
  and another lease id is refused with `PROVISIONING_CONFLICT`. Changed terms, a
  renewal past the accepted maximum and a renewal that drops a deadline are
  refused with `CONSENT_REQUIRED`. A lease that has already ended cannot be
  reserved.

## Parse, don't validate

Commands cross one parse boundary and become derived domain types before the
reducer sees them: instants, fencing tokens, subject refs, and one-time action
references are parsed values, not raw strings, so an unbounded or unscoped input
is unrepresentable inside the state machine. The protobuf records in
`data-models/` are the wire form of the durable aggregate.

## Event architecture

`reduce` is the pure core of the claim coordinator **actor**. It accepts
**commands** (`BeginClaimItem`, `VerifyOwnership`, `RotateCapabilityBinding`,
`ExpireGuestLease`, …) and returns **events** (`ClaimItemStarted`,
`OwnershipVerified`, `CapabilityBindingRotated`, `GuestLeaseExpired`,
`GuestLeaseCleanupRequested`, …) that the host appends to the durable **event store**. **Projections** fold that stream
into the **materialized views** the CLI and site read; periodic **snapshots**
back the **read store** that answers current status. Provider effects happen
outside the event-store transaction, keyed by idempotency and adopted on an
ambiguous timeout, so a retry never creates a second provider resource.

## Admission controls

`admitAnonymousDeployment` is the pure gate in front of everything above.
Anonymous provisioning spends an operator's money and free tier, so a request is
checked against per-session and per-risk-bucket quotas, concurrency ceilings,
sponsor resource counts and budget, TTL and rollback-window bounds, payload and
file-count limits, and a poll interval before an offer is ever compiled. Every
violated ceiling is reported, not just the first. A limit, count, amount or time
that is not a whole, non-negative number is refused, so a budget that could not
be read never admits a request. Provider and recipe kill
switches are policy data rather than code, so stopping a misbehaving provider
does not require a deploy.

## One-time actions

A claim URL is bearer authority. `createOwnedOneTimeActionStore` encrypts it at
rest, redeems it once, expires or revokes it independently, and binds it to an
`@hobo/identity-core` `OwnerPrincipal` rather than strings the redeemer
supplies: `put` takes the current `owner` and records its subject, tenant and
namespace; `redeem` takes `{ id, principal, audience, now }` and refuses, as an
unavailable action, unless the store's owner authority holds the principal as
current and `authorizeUse` matches it to the recorded owner. A copied, ended or
expired principal, another owner, another tenant or another namespace is
refused. `authorizeOwnedAction` is that check on its own, for a durable store
that keeps the recorded owner and expiry itself (the CLI's file store).
Every time it takes is whole milliseconds: `put` refuses an unknown, infinite or
fractional `now` or `expiresAt`, and `redeem` and `expire` refuse an unknown
clock with `ONE_TIME_ACTION_EXPIRED` instead of matching nothing.
The package re-exports `createOwnerAuthority` and the `OwnerAuthority` and
`OwnerPrincipal` types, so a provider adapter that
passes an owner through, and its tests, name them from `@hobo/claims`.
`test/owned-one-time-action.property.test.ts` drives put, redeem and
end through `fc.commands` (200 runs, seed 1225). The value never enters an event payload, a log, a
trace, or a public read model; only the reference does.

## Contracts

- `data-models/claims.proto` / `.cue` — records plus the invariants that keep a
  claim honest (a multi-provider bundle cannot call itself atomic; a completed
  item must carry evidence).
- `contracts/pacts/claim-coordinator-strategy.pact.json` — the commands a
  provider strategy sends the coordinator and the state and events it answers
  with, including observation that deliberately does not complete an item.
  `test/claim-coordinator-strategy.pact.test.ts` replays it through `reduce`.

Run `pnpm --filter @hobo/claims test` for reducer, admission, one-time action,
and provider-strategy contract coverage.

The foundation layer also refreshes the root lockfile; `pnpm run install:check`
verifies that current trunk plus these workspaces installs frozen.

## Ordering

One-time actions expire by instant: a clock reading that is not a finite instant is refused rather than treated as not expired.
