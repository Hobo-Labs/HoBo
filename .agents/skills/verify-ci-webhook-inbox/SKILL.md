---
name: verify-ci-webhook-inbox
description: Verify that the CI webhook inbox processes each GitHub delivery id at most once when receiver clocks run ahead or behind.
---

# CI webhook inbox deduplication

**Property:** A delivery id is processed at most once. A redelivery that arrives within GitHub's redelivery window is refused as a duplicate, whatever `receivedAt` stamp the relay gave this or any other delivery.

**Why:** The inbox keeps completed deliveries as tombstones and prunes them after a retention period. When the prune cutoff is compared against the relay's `receivedAt` stamp, one delivery stamped ahead or behind deletes a tombstone early, and a GitHub redelivery is processed again (HOBO-1222).

**Result at sync commit `db2416dbf2b53112673470e90c2c7179e90a0a34`, with the store-clock fix:** PASS for the bounded model and the generated store histories.

## Covered code

- `packages/internal/ci/core/src/sqlite-store.ts`: `acceptWebhook`, `acceptIgnoredWebhook`, `claimWebhook`, `ackWebhook` and the `webhook_inbox` schema.
- `packages/internal/ci/core/src/webhook-inbox.ts`: `parseWebhookEnvelope`.
- `packages/internal/ci/core/test/webhook-inbox.property.test.ts` and the tombstone cases in `packages/internal/ci/core/test/sqlite-store.test.ts`.

## Run

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-ci-webhook-inbox
```

The runner checks `models/WebhookInbox.tla` with tla-next through `scripts/lib/model-check.mts` (`-workers 1`, no JVM) and runs `tests/model-mutations.mts`. The store tests are package tests that workspace-tests runs; `tests/real-code.mts` runs them only against a mutant named by `WEBHOOK_INBOX_VERIFY_PACKAGE_ROOT`. Use `/statechart` with `models/view.mts` to draw the chart.

## Scope and evidence

`WebhookInbox` has three delivery ids, a trusted clock from 0 to 4, a retention of 1 and a redelivery window of 1. Every accept takes any stamp from 0 to 4, so a stamp can be ahead of, behind or equal to the trusted clock. Actions are clock ticks, accept (which prunes first), duplicate refusal and process-and-acknowledge. A redelivery is possible only while the trusted clock is within the window of the id's first acceptance. TLC explores 264,155 distinct states with `PruneClock = "kept"`, which prunes by the store time recorded at accept, and finds no violation of `AtMostOnce` or `TypeOK`.

`tests/model-mutations.mts` checks that each weaker cutoff yields an `AtMostOnce` counterexample:

| `PruneClock` | Cutoff | Counterexample |
| --- | --- | --- |
| `stamp` | the new delivery's stamp | one ahead-stamped delivery |
| `newest` | the earlier of the stamp and the newest stored stamp (#5180) | two ahead-stamped deliveries |
| `acknowledged` | the earlier of the stamp and the newest acknowledged stamp (#5265) | an acknowledged ahead-stamped delivery |
| `capped` | the earlier of the stamp and the trusted clock | an acknowledged delivery stamped behind |

`webhook-inbox.property.test.ts` drives the real `SqliteCiStore` with `fc.commands` (200 runs, seed 1222, up to 40 commands): advance the store clock by an hour to eight days; deliver one of four ids stamped a year or eight days behind, on time, or eight days or a year ahead; replay an accepted delivery's signed body under one of two new ids with any of those stamps; and claim and acknowledge the next delivery. It requires every first delivery to be accepted, every redelivery within three days and every same-body replay within 24 hours of store time to be a duplicate, and every id to be acknowledged at most once. Against the earlier cutoffs it fails with the counterexamples above. With tombstones on the store clock but the replay window still on `receivedAt`, it fails when an original stamped a year behind is replayed under a new id on time.

The model assumes the store clock is trusted: if it jumps forward, tombstones age out early. The model covers delivery-id deduplication only. The generated histories also cover the 24-hour body-hash check; `sqlite-store.test.ts` covers the rate window on the store clock, admission limits, claim expiry, retries and quarantine. It is not a proof that the TypeScript refines the model.

For implementation mutation, copy `packages/internal/ci/core` into a scratch package with linked `node_modules`, set `WEBHOOK_INBOX_VERIFY_PACKAGE_ROOT` to it, and restore a stamp-based cutoff. `tests/real-code.mts` must fail. Then rerun the skill unmodified.

## Keep in sync

Review covered code changes since the sync commit. Update the model and the generated histories, replay each counterexample against the store, run the mutations, regenerate the chart, and advance the sync commit after confirming correspondence. Use `/maintain-formal-verification-skill`.
