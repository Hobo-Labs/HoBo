---
type: Runbook
title: "HoBo.CD runbook: On-call escalation"
description: "Pages, missed deadlines and human answers. Assembled from the Runbook section of packages/internal/cd/core/src/escalation/README.md."
tags: [hobo, cd, runbook, escalation]
---

# HoBo.CD runbook: On-call escalation

Pages, missed deadlines and human answers. This page is assembled from the **Runbook** section of `packages/internal/cd/core/src/escalation/README.md`,
which stays the source of truth; update that section and re-assemble. The
symptom index is [index.md](./index.md).

## Procedures

- **`escalation.Exhausted` was recorded.** Nobody answered in any round. Contact
  the responders another way. An acknowledgement at the provider is still
  recorded for 24 hours. Check the schedule, `ackTimeoutMs` and `maxRounds`.
- **`escalation-no-responder`.** The rotation returned nobody. Fix the schedule
  at the rotation source. The page goes out on the next attempt, within
  15 seconds.
- **`escalation-undeliverable`.** The receiver rejected every responder, so
  nobody was paged. Correct the receiver's settings. HoBo tries one responder
  per `ackTimeoutMs` until a page is accepted, then all rounds are available.
- **`escalation-advance-failed`; `step:escalations` fails in `/v1/cd/ready`.**
  The rotation or the receiver is unavailable, or its credentials were refused.
  Check both. A page that was attempted and not accepted is retried with the
  same key, and its deadline has not started.
- **A page was delivered and the escalation went on.** A delivery receipt is not
  an acknowledgement. The responder must acknowledge at the provider.
- **A new incident did not page.** Its notification had the same identity as an
  earlier one. Send a new `idempotencyKey` for each incident.
