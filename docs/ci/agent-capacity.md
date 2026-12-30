---
type: CI Runbook
title: "Size an agent dispatch host and shed load safely"
description: "Replay seeded agent load, find the saturation point, size a host, and respond when the queue, provider, budget or journal is under pressure."
tags: [hobo, ci, agents, capacity, runbook]
---

# Size an agent dispatch host and shed load safely

Every number on this page is **non-production**. The provider is simulated,
the demand is invented, and the runs shared one development container. Use
the method and replace the numbers with your own. Nothing here is a ratified
service level, error budget or cost ceiling.

## Run the load

Install the [development tools](../development/mise.md) and locked
dependencies, then run from the repository root. No credentials, network or
paid inference are used.

```sh
pnpm exec turbo run build --filter=@hobo/runtime-core...
pnpm --filter @hobo/runtime-core run bench:agent-load
pnpm --filter @hobo/runtime-core run bench:agent-load --clock wall
pnpm --filter @hobo/runtime-core run bench:agent-load --saturation
```

The runner drives the real dispatcher, budget pool and SQLite journal through
four stages: peak, a burst at twice peak, a soak at peak with faults, and
recovery at half peak. It prints one JSON report.

| Clock | Use it for | Limit |
| --- | --- | --- |
| `virtual` (default) | Repeatable queueing, fairness and budget results. The same seed and options give the same `outcome`. | SQLite time does not delay work. Read it from `host.operationMs`. |
| `wall` | Real pacing on the host you want to size. | Results vary with other load on the host. |

| Option | Default | Meaning |
| --- | --- | --- |
| `--seed` | 1162 | Arrivals, provider latency and token use |
| `--peak` | 8 | Total jobs per second at peak |
| `--slots` | 8 | Concurrent inferences on the host, as a whole number |
| `--latency-scale` | 1 | Multiplies simulated provider latency |
| `--peak-seconds`, `--burst-seconds`, `--soak-seconds`, `--recovery-seconds` | 60, 30, 600, 60 | Stage lengths |
| `--saturation` | off | Doubles the rate from `--peak` up to `--max-rate` until a step fails. Runs without faults or token ceilings |
| `--step-seconds`, `--max-wait-ms` | 8, 2000 | Step length and the longest acceptable p99 queue age. A step also fails when over 1% of its jobs do not complete |

The load has four tenants with 60%, 20%, 10% and 10% of background traffic.
The largest sends most of it from one owner and adds up to 12 pull requests at
once every 10 seconds (24 in the burst). Alerts make up 5% of all jobs. The
soak throttles one provider, slows journal appends and then rejects them, for
up to 30 seconds each. One tenant has a token ceiling it is meant to reach.

The short variant in
`packages/internal/runtime/core/test/authoring/agent-load.test.ts` runs in CI.
It fails if an owner starves, a tenant passes its token ceiling, or refused
work reaches the provider. The clocks, stages and percentiles live in
`test/setup/load` so that other packages can replay the same load shape.

## Read the report

- `queueAgeMs` runs from the scheduled arrival to the first claim, so a late
  host cannot hide its delay.
- `providerMs` is simulated provider time. `platformMs` is the rest of the
  response: intake, queue, dispatch, retry delay and settlement.
- `refused` separates a full queue, an exhausted budget and an unavailable
  journal. All three happen before inference.
- `recoveryMs` is the time from the end of each disturbance until no job waits.
- `expired` counts jobs that passed their deadline while waiting.
- `host` holds memory, journal size and operation times for this machine. The
  injected append delay is left out. `emptyClaim` is a poll that found no work.

## Reference runs

Node 24.22.2 in a shared container with 4 vCPUs at 2.1 GHz and 15 GiB of
memory, seed 1162, 8 slots, 23 December 2026.

One simulated hour of soak on the virtual clock, 30,017 jobs offered:

| Stage | Offered/s | Completed/s | Queue age p95 / p99 ms | Provider p95 / p99 ms | Platform p95 / p99 ms | Refused: queue / budget / journal |
| --- | --- | --- | --- | --- | --- | --- |
| Peak | 8.0 | 8.0 | 1,521 / 1,982 | 1,294 / 1,973 | 1,584 / 2,049 | 0 / 0 / 0 |
| Burst | 16.3 | 11.4 | 7,153 / 7,918 | 1,266 / 1,937 | 7,153 / 7,918 | 114 / 0 / 0 |
| Soak | 8.0 | 7.6 | 1,519 / 2,750 | 1,324 / 1,927 | 1,540 / 2,974 | 212 / 1,195 / 230 |
| Recovery | 3.7 | 3.5 | 211 / 424 | 1,181 / 1,419 | 211 / 430 | 0 / 13 / 0 |

The run made 28,380 provider calls with 128 timeouts and used 28.4 million
synthetic tokens. No tenant passed its ceiling and every admitted job was
claimed. The backlog cleared 7 seconds after the burst, 24 seconds after the
provider pause and 2 seconds after the journal faults.

Ten minutes on the wall clock (45, 30, 480 and 45-second stages), 4,855 jobs
offered. Other builds and checks ran on the machine at the same time, so read
the longest times as an upper bound:

| Stage | Offered/s | Completed/s | Queue age p95 / p99 ms | Provider p95 / p99 ms | Platform p95 / p99 ms | Refused: queue / budget / journal |
| --- | --- | --- | --- | --- | --- | --- |
| Peak | 8.6 | 8.5 | 1,606 / 2,038 | 1,281 / 2,097 | 1,644 / 2,170 | 0 / 0 / 0 |
| Burst | 15.7 | 10.8 | 7,500 / 8,890 | 1,292 / 1,776 | 7,502 / 8,892 | 119 / 0 / 0 |
| Soak | 7.9 | 6.8 | 2,025 / 29,555 | 1,317 / 1,838 | 2,334 / 30,716 | 184 / 159 / 211 |
| Recovery | 4.5 | 4.3 | 285 / 530 | 1,322 / 1,660 | 286 / 533 | 0 / 15 / 0 |

The faults last as long as in the hour run but fill more of this soak, so its
p99 is a job that waited out a fault. No tenant passed its ceiling and no
admitted job was left unfinished. One job was dead-lettered when its tenant's
budget ran out. Submit, claim and settle each stayed under 4 ms at p99, the
one-per-second deterministic check ran all 600 times and at most 11 ms late,
and memory peaked at 184 MB.

Saturation, with no faults:

| What limits the host | Sustained | Saturated | At saturation |
| --- | --- | --- | --- |
| Provider slots (virtual clock, 8 slots, 60-second steps) | 8/s | 16/s | 11.1 completed/s, queue age p99 9,675 ms |
| Dispatcher and journal (wall clock, 64 slots, provider latency × 0.01, 6-second steps) | 256/s | 512/s | 387 to 461 completed/s, 7% to 20% refused, intake p99 up to 182 ms late (two runs) |

With realistic provider latency the slots run out long before the journal does.

## MCP gateway runs

`pnpm --filter @hobo/mcp bench:gateway-load` replays the same stages against
the real MCP server with a simulated backend. Six agents in three tenants call
tools and read projections. One agent floods its call limit (120 calls per
minute) and one observer polls faster than its read budget (ten, then one per
second). The soak adds a slow backend and an outage. These numbers are
**non-production** evidence too.

One simulated hour, seed 1162, 34,433 calls:

| Stage | Offered/s | Completed/s | Throttled | Response p95 / p99 ms |
| --- | --- | --- | --- | --- |
| Peak | 9.5 | 5.5 | 242 | 456 / 671 |
| Burst | 17.4 | 9.5 | 237 | 404 / 547 |
| Soak | 9.2 | 5.3 | 13,825 | 443 / 652 |
| Recovery | 4.6 | 3.5 | 64 | 403 / 624 |

All 14,368 throttled calls belong to the two noisy callers. The other four
callers were never throttled, and no throttled call reached the backend. In
the soak, 39 reads timed out on the slow backend and 112 calls failed in the
outage.

Ten minutes on the wall clock, 5,579 calls. Other builds and checks ran on the
machine for part of it. Response times are almost all simulated backend time:
the server itself added at most 6 ms at p99. Refusing a call took 0.37 ms at
p99, calls started at most 6 ms late, and memory peaked at 192 MB with the
runner. In both runs, commands and reads completed again within 1.2 seconds of
each fault ending.

Saturation on the wall clock, with every call from a different agent and no
faults: 16,384 calls per second sustained in 6-second steps, saturated at
32,768.

Plan for these limits:

- The gateway limits the rate per agent, not the number of calls in flight.
  Work in flight grows with agents × rate × backend latency, and every agent
  can spend its full burst at once. Cap concurrency at the backend.
- Each server keeps every audit and throttle event in memory until it exits,
  even when it also writes them to a sink. The hour above held 34,515 events,
  about 19 MB. Restart long-lived servers on a schedule that fits your memory.
- The `hobo-mcp` server applies the call limit only to delegated sessions.
  Other sessions have no call limit. The code and documentation do not say
  whether that is intended, so do not rely on a limit there.

## Event ingestion runs

`pnpm --filter @hobo/ci-gh-actions bench:webhook-load` replays the same stages
against the real relay handler, webhook admission and SQLite inbox. Processing
is simulated at about 80 ms per delivery. Three GitHub App installations send
signed events, one of them floods the inbox with a job matrix of 15 events per
second for a minute, and the soak adds a throttled provider and a store outage.
These numbers are **non-production** evidence too.

One simulated hour, seed 1162, 4,912 deliveries, with the relay host's default
of 10 deliveries every 5 seconds:

| Installation | Offered | Refused by the limit | Inbox age p95 / p99 |
| --- | --- | --- | --- |
| busy (floods) | 3,311 | 380 | 283 s / 312 s |
| steady | 1,010 | 0 | 4.5 s / 5.3 s |
| quiet | 591 | 0 | 4.4 s / 4.8 s |

Refused deliveries were never stored or processed. Every accepted delivery was
processed once, after up to six attempts. The store outage turned away 21
deliveries, and the sender must deliver them again.

Ten minutes on the wall clock gave the same picture for 1,109 deliveries: busy
277 s, steady 21 s and quiet 4.4 s at p95. Its faults fill more of the soak.
The five-second tick ran at most 11 ms late.

Saturation with no faults, in 5-minute steps on the virtual clock:

| Deliveries per tick | Sustained | Saturated |
| --- | --- | --- |
| 10 (relay host default) | 1/s | 2/s |
| 50 (the inbox drain's own default) | 8/s | 16/s |

- Processing is serial, so the batch size and tick interval set the ceiling:
  at most 2 deliveries per second with the relay host's defaults. Compare that
  with your peak event rate first.
- Admission allows 600 deliveries per installation per minute, far more than
  the default host processes. A flood that passes admission still builds a
  backlog. Alarm on inbox age, not only on refusals.
- Claims take turns between installations. Repositories inside one
  installation share its turn.
- A stuck agent does not hold up intake or processing. The CI test proves it on
  the real relay host.

## Size a host

1. Measure arrivals per second at peak and mean provider time per job,
   including timeouts and retries, from your pilot.
2. Set slots to `peak × mean provider seconds ÷ 0.7`, and check the provider's
   own concurrency quota first. The reference load needs about 0.75 seconds
   per job, so 8 slots ran near 75% busy at 8 jobs per second.
3. Set the queue limits from the longest wait you accept. The total across all
   tenants on the host is `slots ÷ mean provider seconds × wait`. Divide that
   total between the tenant queues and keep each owner limit below its
   tenant's. The runner allows 32 per tenant and 24 per owner, which is why its
   burst waits reach several seconds.
4. Make the lease longer than the provider timeout plus the longest provider
   pause or journal outage you expect to ride out. The dispatcher refuses to
   settle finished work while the provider is marked not ready, so a shorter
   lease lets that work be dispatched again.
5. Plan for about 3 kB of journal per admitted job (submit, claim, settle), or
   roughly 85 MB for the 28,000 jobs above, plus a write-ahead log of about
   4 MB. Checkpoint history and evidence are extra and were not measured.
6. Give each journal partition one writer. Add hosts by partition.
7. Repeat the saturation run on the release host, then the soak for at least
   an hour with nothing else running. Peak memory in the report includes the
   runner's own records, so measure the deployed process too.

## Scale on these signals

| Signal | Read it as | Act |
| --- | --- | --- |
| Queue age p99 rises while slots are full | Slot saturation | Add slots within provider quota, then hosts |
| Queue age rises while slots are idle | A paused provider, a journal fault or missing workers | Fix the cause. More hosts will not help |
| Claim or settle p99 rises, or intake runs late | Journal or CPU saturation | Split the partition or move to faster storage |
| Queue refusals from one owner | A noisy owner at its limit | Nothing, if other owners are on time |
| Budget refusals | A spent ceiling | An owner decision. Do not add capacity |

## Shed in this order

1. Excess from the noisiest owner, through its queue limit.
2. New work for a tenant whose budget is spent. Refuse it before the queue.
3. Claims for a paused provider. Queued work waits and keeps its place.
4. Batch and pull request analysis, by stopping its submissions.
5. Agent analysis of alerts.

Never shed deterministic checks or alert delivery. Run them outside the agent
queue, the budget and, where possible, the process. In the hour
run, 5 of 1,500 alert jobs met a full queue because they shared a tenant queue
with reviews. An alert must reach people without an agent.

## Alarms and remediation

Set each threshold from your approved targets. The runner does not wire these
alarms up.

| Alarm | First response | Close when |
| --- | --- | --- |
| Oldest eligible job exceeds the wait target | Compare slots, provider readiness and journal errors, then use the signal table | Queue age is back under target for a full window |
| Provider throttled or timing out | Honor the retry time. Leave claims paused. Do not switch billing mode without consent | A call succeeds and the backlog drains |
| Journal rejects or slows appends | Stop intake, check disk space and the volume. Keep workers running so they can settle | Appends succeed and held settlements reach zero |
| Settlement still held as its lease nears expiry | Restore the provider or journal. Reconcile by checkpoint before any retry | No abandoned settlements |
| Tenant near its token or spend ceiling | Tell the budget owner. Let the ceiling hold | The owner approves a new window or ceiling |
| Dead letters increase | Read the failure reason and recover with a new task after review | `deadLetters()` is empty or explained |
| Deterministic check late or missing | Treat as an incident. Stop agent work on that host | Checks run on time with agents still off, then on |
| Disk or journal growth above plan | Archive closed history under the retention policy | Free space covers the retention period |

For a lost worker or journal, follow [worker recovery](agent-recovery.md).

## Still open before production

- Pilot demand, and approved wait, response, error-budget and cost targets.
- An isolated soak and saturation run on the sized release host.
- More than one host sharing a budget. See the limit below.

## Keep a budget across restarts

`createAgentBudget` keeps its counters in memory. Two hosts with the same
ceiling can spend it twice, and a restart starts the count again.
For workers on one machine, [open the same durable accounting window](../../packages/internal/runtime/core/README.md#keep-an-allowance-across-local-worker-restarts)
with `openAgentBudgetWindow`. If a restart cannot reopen that window, pause
admission and reconcile outstanding reservations. Do not initialize a new
window on recovery. Across machines use one transactional quota authority
or divide the ceiling into fixed shares whose sum stays inside the approved
total. Keep the provider's own spend limit as the backstop.
