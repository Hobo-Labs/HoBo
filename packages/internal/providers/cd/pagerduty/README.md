# PagerDuty for HoBo CD escalation

`@hobo/cd-pagerduty` supplies the two ports of `@hobo/cd-core/escalation` from
the PagerDuty REST API v2: who is on call, and the paging of one person.

```ts
import {
  createPagerDutyReceiver,
  createPagerDutyRotation,
  readPagerDutyConfig,
} from "@hobo/cd-pagerduty";

const selected = readPagerDutyConfig(env);
if (selected.ok && selected.value) {
  const deps = { config: selected.value, credentials, http };
  const rotation = createPagerDutyRotation(deps);
  const receiver = createPagerDutyReceiver(deps);
}
```

## Configuration

| Setting | Value |
|---|---|
| `HOBO_CD_PAGERDUTY_SERVICE_ID` | The PagerDuty service that owns the incidents |
| `HOBO_CD_PAGERDUTY_CREDENTIAL_REF` | `owner://NAME` of a REST API key that can read on-calls and write incidents |
| `HOBO_CD_PAGERDUTY_FROM_REF` | `owner://NAME` of the email address of a user in the account. PagerDuty requires it on every write. |
| `HOBO_CD_PAGERDUTY_REGION` | `us` (default) or `eu` |

The `rotationId` of an escalation policy is the id of a PagerDuty escalation
policy. The adapter reads its on-call people and levels. The owner store
resolves both references for every request. Neither value is kept or logged.

## Behavior

- **One PagerDuty incident follows the escalation.** Its `incident_key` is the
  escalation id. Before it creates one, the adapter looks for the key, so a
  repeated request finds the incident instead of paging twice.
- **HoBo escalates, not PagerDuty.** The incident is assigned to one person
  instead of an escalation policy. When a deadline passes, the adapter assigns
  the same incident to the next person.
- **Paging the same person twice in a row opens one more incident.** Its
  `incident_key` is the key of that page, so a repeated request finds it. An
  answer to any incident of the escalation counts.
- **A notification is a delivery receipt.** It comes from a `notify_log_entry`,
  which records that PagerDuty notified the person. It does not show that the
  person read it.
- **Only a person can answer.** An acknowledgement or resolution counts when its
  log entry names a user. One made by a service or an integration does not, and
  the next page reopens the incident.
- **Responses.** A 400 on an assignment rejects that responder and the next one
  is paged. An incident that answers 404 has no receipts, and the next page
  opens a new one. Every other error is thrown, and HoBo repeats the request.

## Contract

`test/contracts/pagerduty.pact.test.ts` generates the consumer pact from the
[REST API reference](https://developer.pagerduty.com/api-reference/), read on
2026-12-23. It then replays the pact against the fake PagerDuty that the other
tests use, so the fake cannot drift from the contract. PagerDuty has not
verified the pact, and no test calls PagerDuty.
`test/escalation.test.ts` runs a page, a missed acknowledgement, an escalation
and a human answer across restarts of a SQLite journal.

## Operations

| Code | Action |
|---|---|
| `pagerduty-credential-unavailable` | The owner store has no value for a configured reference. Add it there. |
| `pagerduty-unauthorized` | Check the API key's permissions and that the From address belongs to a user in the account. |
| `pagerduty-rate-limited` | HoBo tries again on a later tick. Look for other users of the same key. |
| `pagerduty-unavailable` | PagerDuty did not answer or failed. HoBo repeats the request with the same incident key. |
| `pagerduty-request-refused` | Check that the service, the escalation policy and the region are right. |
| `pagerduty-response-invalid` | The response has an unknown shape. Compare it with the API reference. |
| `escalation-undeliverable` with `request-refused` | PagerDuty refuses the assignment. Check the service id, the From address and that the people can be assigned. |

## Testing

The package `typecheck` covers every file under `test/`.
