---
name: verify-relay-session-families
description: Verify relay MCP OAuth codes, refresh-token rotation, family revocation and the sign-out-everywhere epoch against a TLA+ model and the real session-family code.
---

# Verify relay session families

Run manually from the repository root with Node 24 and installed workspace dependencies.

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-relay-session-families
```

Use only a trusted checkout. The runner executes TypeScript checks and TLA+ models with one worker. It needs no credentials, live account, GitHub App or config service. Keep these checks out of deployment workflows. A missing check, timeout, surviving mutant or unreached witness fails verification.

## What the checks establish

`models/RelaySessionFamilies.tla` models the lifecycle code → token → refresh: minting authorization codes, redeeming them, rotating refresh tokens, the access tokens each grant yields, family revocation on replay, and sign-out-everywhere as a read, then a write of the account's epoch by one of several relay instances.

| Invariant | Property |
| --- | --- |
| `CodeRedeemedOnce` | An authorization code yields tokens at most once. |
| `ReplayedFamilyUnusable` | Once a code or refresh token of a family is presented a second time, no access token of that family is usable and no refresh token of it can be refreshed. |
| `SignedOutUnusable` | A family signed in before a completed sign-out started has no usable access token and no refreshable token, measured by the family's sign-in time. |
| `NoTokenAfterSignOut` | No code redemption or refresh issues a token for a family signed in before the current epoch. |
| `EpochMonotonic` | The epoch never decreases, with two concurrent sign-outs. |
| `SignOutHolds` | The epoch is never below the latest completed sign-out's start plus one. |

The bound is two codes, two relay instances, three tokens and three clock values: 262,255 states, 96,615 distinct.

`tests/models.mts` checks the model, then twelve weakened guards, each of which must break its named invariant: forgetting a redeemed code, keeping a replayed code's or refresh token's family, reusing a refresh token, ignoring the family or the epoch on access, comparing a token's own issue time instead of its family's sign-in time, ignoring the epoch on refresh or redemption, restarting the family's sign-in time on rotation, an unlocked sign-out, and a commit that ignores when the sign-out started. Four witnesses must be reachable: a replay, a rotation, a sign-out, and a sign-out with no usable token left.

## What the model found

Checking each token's own issue time against the epoch is not enough. A sign-in that started before a sign-out can redeem its code or rotate its refresh token while the epoch write is in flight and receive tokens issued after it. The implementation therefore carries the family's sign-in time through the code, every refresh token, owner-login sessions and account credentials, and compares that. Concurrent sign-outs that read and write the control credentials without a lock can lower the epoch; the relay serializes them with the `owner-sign-out` cache lock and writes the larger of the stored epoch and now plus one.

## Connection to the implementation

- `checks/families.mts`, which `tests/verify.mts` loads after building what it imports, drives `CacheRelaySessionFamilies` (`packages/internal/providers/ci/gh-actions/src/relay-cache/sessions.ts`) on the in-memory Redis engine through all 625 sequences of four spend and revoke steps, comparing every answer with the model's at-most-once rule, and checks spent markers until expiry and revocation for 30 days. It then checks `createRelayOwnerLogin`'s `admits` and authenticator (`src/relay-owner-login.ts`) on 64 combinations of epoch, sign-in time, revocation and family.
- `test/relay-mcp-oauth.test.ts` in `@hobo/ci-gh-actions` runs an `fc.commands` model of sign-in, redemption, refresh, use, sign-out and time against the real OAuth handlers.
- `apps/relay/src/owner-sign-out.ts` is the locked epoch write; `apps/relay/test/owner-sign-out.test.ts` covers it.

Review the transitions alongside `src/relay-mcp-oauth.ts` and `src/relay-owner-login.ts`. Rerun these checks when changing grant payloads, spend or revoke semantics, the epoch comparison or the sign-out write. Replay any counterexample against the implementation before changing a bound.

## Limits

The proofs apply to the stated model and bound. The executable traces sample the implementation separately. They assume an atomic `putIfAbsent`, a cache that keeps entries for their TTL, a lock held for less than its one-minute TTL, unforgeable sealed tokens and relay clocks within a millisecond of each other at the epoch boundary. A cache flush forgets spent and revoked markers; the epoch, held in the config service, still ends every earlier session. The checks do not establish cryptographic security, cache or config-service durability or end-to-end deployment.
