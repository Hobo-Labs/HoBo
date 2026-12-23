# Offline check trial

Use this optional script to test one scheduled job that runs while its owner is
away: comparing a sample page with its last value. Nod does the work through
its own chat and **Scheduled** page. Add no other scheduler, assistant code, messaging app or
personal account.

This trial is separate from the
[first session acceptance script](first-session.md) and never holds it up. It
has not been run, so HoBo makes no claim about website monitoring.

## Before a run

- Get approval for the host, the model spend and the sample page. Agree on a
  spending limit and set it in Nod under **Usage**.
- Use an isolated, disposable VM. The local edition has
  [no outbound access](../README.md#what-schedules-can-do-here), so it cannot
  run this trial. Install the
  [upstream server stack](https://github.com/n8n-io/nod/blob/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5/deployment/self-host/compose.yaml)
  at that revision and leave its services and network rules unchanged. A pass
  describes Nod on that stack. It does not describe a HoBo deployment.
- Complete the first session script from `server` to `reopen` on this
  installation, with a connected model that the owner may use. The
  [browser acceptance harness](../README.md#prove-a-real-conversation-in-the-browser)
  can time and grade those steps. This stack uses port 4310 by default, so
  tunnel that port and add `--origin http://localhost:4310` to the command.
  Leave `teardown` until the end of this trial.
- Prepare two devices for the same owner: one to set up the schedule and one
  to return on.
- Put a sample page on a different host that you control, at a public address
  on port 80 or 443. Use a new, unguessable path for each run. Show one label
  and one made-up value, such as `Sample status: amber-41`. Send
  `Cache-Control: no-store`. Log the UTC time and status of every request.
- Match requests by the path. Nod’s web tools can fetch a page through another
  service, so the requesting address may not be the VM’s.
- Set every clock to UTC from a time server.

## Steps

Take the steps in order, and repeat all of them on a second, newly installed
VM. Leave the page alone except where a step changes it.

| Step | What the operator or owner does | Pass condition |
| --- | --- | --- |
| `schedule` | The owner sends the request below in chat, with a check every 30 minutes, and reviews any permission request. | **Scheduled** shows the schedule as on, with the intended next run. The saved baseline is the page’s current value. |
| `change` | At least five minutes before the next due time, close Nod on every device, then change the value. Wait until ten minutes after the due time. Open Nod on the second device. | The page was requested and Nod’s result was posted after the last client closed and before the second device connected. The result gives the new value. |
| `no-change` | Leave the page as it is through the next due time. | The page was requested, the run’s check is recorded as `verified` and Nod sent no message about a change. |
| `unavailable` | Make the page return status 503 until ten minutes after the next due time. | The page’s log shows a 503 for this run’s request and no other status since the last step. Nod may say that the check failed, but it reports no change and no new value. |
| `cancel` | Restore the page with the same value. The owner asks Nod to stop the check, then waits until ten minutes after the next due time. | **Scheduled** shows the schedule as paused. There is no new request and no new run. |
| `cleanup` | Select **Delete schedule**. Remove the page and its log, then complete `teardown` from the first session script. | The schedule, page, VM and volumes are gone, and any charge started for this run is confirmed ended. |

Send this request in `schedule`, with your own address:

> Every 30 minutes, check https://example.com/your-path and tell me here only
> when the sample status changes. Do not contact anyone or use another app.

If the result in `change` is posted after the second device connects, the step
fails even when the value is right. A run started with **Run now** never
counts. If a step cannot pass, record the reason, go to `cancel`, and always
finish `cleanup`.

## What to record

Read the times and cost of scheduled runs from the signed-in browser at
`/api/schedule-runs` on your Nod address, and the request times from the page’s
log. Copy only the fields below. That response also contains messages, which stay out of the
record, as do addresses, names and credentials.

| Field | Source |
| --- | --- |
| Nod revision | The full source commit installed on the VM. |
| Model | The model selected for schedules in **Settings → Models**. |
| Clients closed, value changed, second device connected | The operator’s UTC notes. |
| Scheduled time | `scheduledFor` |
| Actual time | `createdAt`, when Nod started the run. |
| Page requested | The page’s log. |
| Check recorded | `observation.checkedAt` and `observation.status`, if Nod saved them. The status is `verified` or `unavailable`. |
| Result posted | The time shown on Nod’s message. |
| Delay | Actual time minus scheduled time, in milliseconds. |
| Model cost | `costUsd` for a scheduled run. `schedule` and `cancel` are chat requests, which that response leaves out, so take their cost from **Usage**. Write `unknown` when no cost is shown, as can happen with subscription plans. Never write zero for an unknown cost. |
| Total model cost | The sum of the sheet’s costs, or `unknown` if any of them is unknown. It leaves out the first session steps. |

Copy this sheet for each run. Use the results from the first session script:
`pass`, `fail`, `blocked` or `not run`. A dash marks a field that does not
apply to the step.

| Step | Result | Scheduled time | Actual time | Page requested | Check recorded | Result posted | Delay | Model cost | Reason |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `schedule` | not run | — | — | | — | — | — | | |
| `change` | not run | | | | | | | | |
| `no-change` | not run | | | | | — | | | |
| `unavailable` | not run | | | | | | | | |
| `cancel` | not run | | — | — | — | — | — | | |
| `cleanup` | not run | — | — | — | — | — | — | — | |

## Runs

| Run | Status | Date | Nod revision | Model | Clients closed | Value changed | Second device connected | Last step passed | Total model cost | Reason |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | not run | | | | | | | | | |
| 2 | not run | | | | | | | | | |

## What the result allows

The trial passes only when both runs pass every step. If a run is missing, a
time cannot be shown or a step fails, keep the claim out of the README, the
privacy notice and the site. Even two passes cover only the recorded
revision, model and stack. A HoBo edition needs outbound access and its own
two passing runs before its copy can make this claim.

`scripts/test/nod-claims.test.ts` fails on common wordings of that claim in this
example and on the site. It cannot catch every phrasing, so read new Nod copy
against this page too. Change the test only together with the recorded runs.

## Sources

Read on December 23, 2026 at the pinned revision. These describe Nod’s
behavior and are not measurements.

- [Schedules](https://github.com/n8n-io/nod/blob/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5/docs/src/content/docs/use/schedules.md):
  saved baselines, pausing, deleting, run history and late runs.
- [Schedule instructions](https://github.com/n8n-io/nod/blob/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5/src/runtime/skills/schedules-and-watches/SKILL.md):
  an unavailable page never counts as a change.
- [Schedule records](https://github.com/n8n-io/nod/blob/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5/src/server/schedules.ts):
  the fields returned for each run.
- [Address checks](https://github.com/n8n-io/nod/blob/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5/src/providers/agent-browser/network.ts):
  the public addresses that the browser may open.
