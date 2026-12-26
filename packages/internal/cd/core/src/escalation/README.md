# `@hobo/cd-core/escalation` — on-call escalation

Pages the person on call for an incident, escalates when nobody acknowledges
in time, and records what a human decided. The module knows no vendor: a
rotation and a paging service are two ports, supplied by the composition root.

```ts
import {
  createEscalationNotifier,
  createEscalations,
} from "@hobo/cd-core/escalation";

const escalations = createEscalations({ store, rotation, receiver, telemetry });
const notify = createEscalationNotifier({
  escalations,
  channels: new Map([
    ["on-call", { rotationId: "primary", ackTimeoutMs: 300_000, maxRounds: 3 }],
  ]),
  otherwise: notifications,
});
const service = createCdService({ ...deps, escalations });
```

A pipeline `NOTIFY` hook that names an on-call channel opens an escalation.
Every other channel goes to `otherwise` unchanged. The service host advances
open escalations in its `escalations` step.

## Ports

| Port | Contract |
|---|---|
| `RotationSource.onCall` | Who is on call for a rotation at an instant, with an escalation level. Lower levels are paged first. |
| `PageReceiver.page` | Page one responder. The receiver must send at most one page per `idempotencyKey`. `accepted` means that it took the page; `rejected` means that this responder cannot be paged. Any other fault throws and is retried. `previousResponderId` is the person who holds `pageRef`; when it equals `responderId`, the same person is paged again. |
| `PageReceiver.observe` | The delivery receipts and the human decision for a page so far. An automated acknowledgement is not a human decision and must be left out. |

## Events

One stream per tenant and incident, `cd-escalation-<sha256>`. The bodies are in
`data-models/escalation.proto`, constrained by `data-models/escalation.cue`.

| Event | Meaning |
|---|---|
| `escalation.Opened` | The incident and its policy |
| `escalation.PageAttempted` | A responder was chosen. Written before the receiver is called. |
| `escalation.PageAccepted` | The receiver took the page. The acknowledgement deadline starts here. |
| `escalation.PageRejected` | The receiver refused this responder |
| `escalation.PageDelivered` | The provider reports that a notification reached a person. It never satisfies the deadline. |
| `escalation.DeadlineMissed` | Nobody answered before the deadline |
| `escalation.Answered` | A person acknowledged or resolved the incident |
| `escalation.Exhausted` | Every round ended without an answer |

State is a pure fold of the stream, so a restart or a second host continues
from the journal. Appends use the stream revision as a guard and a key per
fact: two hosts that reach a deadline together record it once.

## Rules

- **One incident, one escalation.** Opening the same incident again returns the
  first one, also after it was answered, and does not contact the provider. The notifier derives the incident from
  the channel and `body.idempotencyKey`. Without that key, the channel, subject
  and body identify it, so a sender whose incidents can recur must send a key.
- **The deadline is an obligation.** Each page is a `page-acknowledgement`
  `ObligationRecord`, judged by `obligationStanding` from `@hobo/contracts`.
- **The provider is read before a deadline is judged.** An acknowledgement that
  was given but not yet read stops the escalation. If the provider cannot be
  read, the escalation goes ahead on time and the tick reports the fault.
- **The rotation is read again for every page.** The first responder in level
  order who was not yet paged in this round is next. After the last one, a new
  round starts, up to `maxRounds`.
- **A rejected responder is passed over at once.** A new round that follows a
  rejection waits one `ackTimeoutMs`.
- **An escalation is exhausted only after somebody was paged.** While the
  receiver rejects everyone, it keeps trying and reports
  `escalation-undeliverable`.
- **An answer from anyone counts**, including one that arrives within 24
  hours after exhaustion. After that the provider is no longer read.

An open escalation is read every 15 seconds (`pollMs`) and at its deadline.

## Metrics

| Metric | Attributes |
|---|---|
| `hobo.cd.escalation.facts` | `fact`: the event type that was recorded |
| `hobo.cd.escalation.failures` | `code`: `escalation-no-responder`, `escalation-undeliverable` or `escalation-advance-failed` |

## Runbook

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
