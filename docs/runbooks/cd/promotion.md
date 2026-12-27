---
type: Runbook
title: "HoBo.CD runbook: Promotion"
description: "Promotion saga, previews, Trails sequencing and rollback. Assembled from the Runbook section of packages/internal/cd/core/src/promotion/README.md."
tags: [hobo, cd, runbook, promotion]
---

# HoBo.CD runbook: Promotion

Promotion saga, previews, Trails sequencing and rollback. This page is assembled from the **Runbook** section of `packages/internal/cd/core/src/promotion/README.md`,
which stays the source of truth; update that section and re-assemble. The
symptom index is [index.md](./index.md).

## Procedures

| Symptom (reason code) | Meaning | Action |
|---|---|---|
| `promotion-placement-unresolved` | The node uses a `placement` and no recorded decision resolves its Camps (or no placement reader is composed). | Decide the placement for the node first; compose `placed: placedCampsFrom({ fanout, placement })`. |
| `lineage-unsatisfied` | The build is not available to the node (not qualified upstream or not soaked). | Promote it through the upstream node, wait for `required_soak_ms`, or record an expiring `build.Bypassed` hotfix for the Camp (`BuildLedger.approve`, governed `build.bypass`). |
| `shadow-required` | A Rail is promoted to ENFORCE without a qualified INFORM node upstream. | Bind it in INFORM first and let posture verification qualify it. |
| `promotion-superseded` | Newer builds were queued for the Camp before this one applied. | Nothing; the newest proceeds. |
| `promotion-aborted` | An operator stopped the promotion; the reason names who and why. Every Camp it changed is restored, except one whose database already contracted (`rollback-past-contract`). | Fix the cause, then promote a build with a new idempotency key. |
| `promotion-not-in-flight` | An abort named a promotion that already finished. | Roll the Camp back with `hobo cd rollback --camp <camp> --reason <text>`. |
| State `AWAITING_WINDOW` (`window-closed`) | A freeze is active; nothing applies (I17). | Wait for the window, or record a governed `window.Overridden`. |
| State `AWAITING_APPROVAL` | A proposal, a `require-approval` gate effect, or `approval_required`. | Decide it with `hobo cd approve <promotion-id>` or `hobo cd reject <promotion-id> --reason <text>` (`hobo cd status` lists it; a human or granted principal), answer the A2H handoff, or the webhook approver's callback. Unanswered requests expire after 24 h. |
| `promotion-gate-denied` | The gate denied; the following reasons name the gate (`policy`, `contracts`, `residency`, `trust`, `posture`). | Fix each named cause; for `unknown-running-versions` rebuild the Camp's running-contract snapshot. |
| `ownership-conflict` | A posture rule contradicts a Set-owned value and the Delta keeps it. | Change the declaration of the named resource, or retire the rule. |
| `fanout-budget-exceeded` | The fan-out's Camp count or summed cost quotes exceed the Rail/entitlement/Station budget. | Narrow the placement or raise the budget; nothing started. |
| `promotion-suite-unsupported` | The host cannot run a verification suite or SUITE hook that the node declares for a target Camp. Nothing was written. | Compose a runner that supports the suite, or remove it from the node. |
| `promotion-verification-failed` | Verification ended FAIL or INCONCLUSIVE; the Camp was rolled back. | Inspect the verification checks named in the promotion's reasons; promote a fixed build. |
| `rollback-past-contract` | The Set to restore is from before a Trails `contract` that completed on the Camp. The message names the promotion that ran it. | Roll back to the Set named in the remediation. To run the earlier build again, run the compensating Trails `expand` first, then promote it. |
| `rollback-contract-uncertain` | A Trails `contract` started on the Camp and either has not finished or its result cannot be read. The Camp keeps its Set, because the earlier one may expect the old data shape. | Finish or reverse the named migration, or restore access to its Trails journal, then roll back again. The rollback reads the result first. You can also roll back to the Set named in the remediation. |
| `rollback-no-predecessor` | The Camp has no earlier Set. | Exposure was zeroed; promote a known-good build or tear down with `hobo down`. |
| `promotion-trails-unavailable` | The build names a migration but no Trails sequencer is composed. | Compose `createTrailsMigrations` (WP18 does this in `hobo serve cd`). |
| `promotion-delta-refused` / `delta-overlap` | Another Delta is open for the Camp. | Find it with `DesiredStateReader`; a promotion that died mid-flight is resumed by `tick`. The next operation on the Camp rejects a Delta that an interrupted one abandoned. |
| `promotion-camp-held` | A promotion, rollback or preview teardown holds the Camp. | Retry the rollback with the same idempotency key once it finishes. A promotion waits for a later tick by itself, and an abort is recorded without waiting. |
| `promotion-journal-conflict` saying an operation was interrupted | A worker stopped or lost a result, so what it changed is unknown. | `tick` resumes an interrupted promotion once its claim lapses. It skips a driver-only promotion such as a release canary: rerun its driver, or abort it with a reason, or promote a newer build if it applied nothing, or roll back with `--to <set-id>`. If the interrupted rollback named `--to <set-id>`, no later operation settled on the Camp and its current Set has not changed, run it again with the same idempotency key. After any other interrupted rollback, inspect the Camp's current Set, then run `hobo cd rollback` with a new idempotency key and `--to <set-id>` naming the Set you want. `hobo cd fanout rollback <id>` does this for a fan-out. An expired preview is torn down without it. |
| `hobo.cd.promotion.contended` rising | Drivers keep finding a Camp claimed (`held`), interrupted (`in-doubt`) or taken over (`lost`). | For `in-doubt`, find the interrupted rollback on the Camp and reconcile it as above. |
| `hobo.cd.promotion.step_error` rising | A port is throwing (transient). | Check the named dependency (orchestrator, verification, approval endpoint); promotions resume on recovery. |
| `approval-signature-invalid` (401 on the callback) | The callback token was not signed with the configured secret. | Check the approver uses the token it received; rotate the secret ref if leaked (old tokens then fail closed). |
| `preview-teardown-refused` | The gate refused a preview's teardown. | Fix the gate causes; `expirePreviews` retries each sweep. |
