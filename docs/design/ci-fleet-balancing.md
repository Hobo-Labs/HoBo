---
type: Design
title: "CI fleet balancing"
description: "How the HoBo CI relay balances jobs across owned and rented runner providers: per-provider financial models rated by the pricing engine, admission through the shared budget policy, and the box relay's routing slip ahead of the queue."
tags: [hobo, ci, finops, fleet, design]
---

# CI fleet balancing

HoBo CI ranks eligible runners by the job’s incremental cost and its use of
included minutes under the account’s [shared budget policy](./shared-budget-policy.md).
When no provider can take the job, it waits on the queue.

The code is the `fleet` module of `@hobo/ci`
([`packages/ci/src/fleet/`](../../packages/ci/src/fleet/)) and the routing
slip issuer in `@hobo/ci-gh-actions`
([`routing-slip-issuer.ts`](../../packages/ci-gh-actions/src/isolated-worker/routing-slip-issuer.ts)).
Operator steps are in the
[runner queue guide](../../packages/ci/RUNNER-QUEUE.md).

## Two ways capacity reaches a job

GitHub matches a job to a runner by label and fixes `runs-on` when the job is
queued. That splits every provider into one of two kinds.

| Binding | How the job gets a runner | Providers |
| --- | --- | --- |
| **Inject** | The job stays on `hobo`. The relay starts a one-shot runner with that label on compute it controls. | Box worker and Vercel Sandbox. Direct Kubernetes pods and the sandbox providers (Boat, Daytona, E2B, Lizard, Northflank, Freestyle, Blaxel, Cloudflare Sandbox, Runloop, Agent37 and Modal) once they have a host driver |
| **Label** | The provider's GitHub App brings the runner. The job must ask for the provider's label before it is queued. | GitHub-hosted, Blacksmith, Depot, Jog, Boat CI, Lizard runners, a remote ARC scale set, the trusted runner on an agent's own box |

Injected capacity is the only kind that can rescue a job that is already
waiting. Label capacity has to be chosen ahead of the queue, so the relay
writes its choice where a workflow can read it without running anything: the
routing slip ([ADR-0181](./adr/routing-slips.md#adr-0181)).

## Financial models

[`models.ts`](../../packages/ci/src/fleet/models.ts) holds one model per
machine class per provider: the rate per runner minute, whether the provider
rounds each job up to a minute, the plan fee, the minutes included each month,
the provider's own ceiling on jobs at once, and which repositories it serves.
Each model names the page its numbers were read from and the day they were read.

A model can also carry the machine's documented **capabilities**: what keeps
one job apart from the provider's other tenants (its own kernel, a user-space
kernel, or a kernel shared with other containers), the longest one machine may
run, the largest machine one job can have, the CPU architectures, and whether
the vendor documents an operator-supplied image, outbound internet, an egress
allow list and self-hosting. Each names the vendor page it was read from. A
flag is true only where the vendor documents the ability, and an absent limit
means none is published, never that there is none. The providers read on
2026-11-10 carry them (Daytona, E2B, Lizard, Northflank, Freestyle, Blaxel,
Cloudflare Sandbox and Runloop); a model without them has no recorded limit.
A figure the vendor does not print for that machine class is marked `derived`
with its arithmetic, and a model past its `validUntil` is refused by the quote
engine, which takes the provider out of rotation instead of trusting a stale
price.

Rates below are for the 4 vCPU class, read on 2026-11-09; the rows from Lizard
to Runloop were read on 2026-11-10.

| Provider | Binding | USD per minute | Included each month | Plan fee | Limits that matter |
| --- | --- | --- | --- | --- | --- |
| Box worker | Inject | 0 | — | — | `HOBO_CI_WORKER_SLOTS` |
| Agent's own box | Label | 0 | — | — | One job; no Docker; no fork jobs |
| Remote ARC scale set | Label | 0 | — | — | The scale set's `maxRunners` |
| Agent37 VM | Inject | 0.000522 (derived) | — | — | 3 instances until the wallet is topped up |
| Boat | Label or inject | 0.0006 (derived) | — | $20 | Public repositories are opt-in; 100 sandboxes |
| Jog | Label | 0.0024 | 2,500 minutes | — | No public repositories |
| Modal Sandbox | Inject | 0.007932 (derived) | — | — | 100 containers on Starter |
| Lizard | Label or inject | 0.00054 | 35,185 minutes | $19 | Runners serve organizations only; Docker inside a sandbox is not documented |
| Northflank sandbox | Inject | 0.002222 (derived) | — | — | Docker inside a sandbox and outbound network are not stated |
| Freestyle VM | Inject | 0.004408 (derived) | — | — | 10 VMs of at most 4 vCPU / 8 GiB on the free plan; no outbound network until the firewall allows it |
| Daytona sandbox | Inject | 0.00552 (derived) | — | — | 4 vCPU / 8 GB is the largest Linux machine; the default class is a container on a shared kernel |
| E2B sandbox | Inject | 0.00552 (derived) | — | — on Hobby, $150 on Pro | One hour a sandbox on Hobby, 24 on Pro |
| Blaxel sandbox | Inject | 0.00552 (derived) | — | — | Billed on memory alone; a sandbox limit of 10 on the free tier |
| Cloudflare Sandbox | Inject | 0.0066 (derived, a ceiling) | 93 minutes | $5 | 4 vCPU / 12 GiB is the largest instance; never stopped for running too long |
| Runloop Devbox | Inject | 0.01056 (derived) | — | — | The plan a 4 CPU size needs is not printed |
| Blacksmith | Label | 0.008 (derived) | 1,500 minutes | — | Organizations only |
| Depot | Label | 0.012 | 1,000 minutes | $20 | Organizations only; public repositories are opt-in |
| GitHub-hosted, public repository | Label | 0 | — | — | 20 jobs at once on the Free plan |
| GitHub-hosted, private repository | Label | 0.006 | account fact | — | Each job rounded up to a minute |

The fleet never multiplies a rate by a duration.
[`pricing.ts`](../../packages/ci/src/fleet/pricing.ts) compiles a model into an
`@hobo/pricing` catalog: a product with a runner-minute meter, a rate card with
the usage charge and the plan fee as a fixed monthly charge, and an allowance
grant for the included minutes. The quote engine rates the month with and
without the job, and the difference is the job's cost. Three consequences fall
out of that without special cases:

- a job inside the included minutes costs nothing, and the first minute past
  them costs the overage rate;
- a plan fee already being paid is not the job's cost, and a plan the job would
  have to open is, in full;
- pricing evidence must cover the entire job reservation.

## Balancing

[`balanceFleet`](../../packages/ci/src/fleet/balance.ts) asks three questions
in order and never merges them.

1. **Can this member run the job at all?** Repository visibility and ownership,
   Docker, forks, whether the job needs a machine nothing else shares, whether
   the machine class is large enough for what the job says it needs, whether
   the provider lets one machine run for as long as the job reserves, the
   member's circuit breaker, its free slots, and whether the label the job is
   queued on can still reach it. A refusal here carries a
   code such as `fleet.capacity`, `fleet.visibility`, `fleet.machine` or
   `fleet.runtime`.
2. **What does the job cost there?** The dispatcher rates every remaining member
   through the pricing engine and ranks them by incremental billed amount. A
   pricing rejection carries the engine's code behind a `pricing.` prefix.
3. **Does the budget policy allow that cost?** Every ranked member goes through
   `evaluateBudgetPolicy` with the measurements CI admission supplies:
   `work.cost`, `work.duration`, `work.concurrent`, `provider.cost` for each
   payer, and `ci.attempts` and `ci.queue.duration` when known. A refusal
   carries the policy's own code, such as `budget.policy.exhausted`.

Two ceilings that admission applies outside the policy are applied here too: the
operator's own ceiling on each payer, and the account's spending ceiling, which
intersects an authored policy's limit. As in admission, a payer or account
already past its ceiling takes no more work, free or not.

Isolation follows admission's rule. A public repository's jobs and every pull
request must run on a machine nothing else shares, so a shared ARC cluster or an
agent's workstation is refused for them with `fleet.isolation`, however cheap it
is.

The authored budget objective ranks every admitted provider. `min-cost`
selects the smallest complete projected charge and prefers usable allowances
when charges tie. `maximize-credits` prefers usable allowances first, then the
smallest charge. Equally ranked members keep the order the operator authored.

An account with its own ceiling and routing strategy goes through the same
evaluator using that ceiling and objective.


## The routing slip

The relay's answer travels as a **routing slip**
([ADR-0181](./adr/routing-slips.md#adr-0181)): the message of a parentless
commit at `refs/hobo/routing-slip`, written by the box relay that leads the
mesh and read by the **Route runners** job with its own token. Per class
(`pr`, `fork`, `trunk`, the planner classes) it gives a `runner`,
a `tier` and a `reason` code, never a figure:

```json
{"pr":{"runner":"hobo","tier":"fleet","reason":"fleet-busy"},
 "fork":{"runner":"hobo","tier":"fleet","reason":"fleet-busy"},
 "trunk":{"runner":"","tier":"refused","reason":"no-capacity"}}
```

The fleet is refused for a class only when no live node serves its label
(`no-node`), when work assigned to it has started nothing for ten minutes
(`stalled`), or when every node refuses for a reason other than its own
running jobs and no counted external pool has a free runner (`no-capacity`).
A busy box is `fleet-busy`, never refused (R4). A pool that cannot be counted
is unknown and refuses nothing (R3). The slip is written on a change and as a
three-minute heartbeat, capped at 20 writes a minute and 300 an hour, and
expires ten minutes after it is issued. An automatic route requires a fresh slip. The box's slot split, pools and holds are committed in
`runnerRouting` (`.hobo/ci.json`), not set on the box.

A usable automatic slip selects the class's fleet label for priced relay admission or refuses that class. A capacity refusal stops the workflow before it publishes a runner label. An explicit pin can select a direct provider, subject to the fork restriction. The planner's `fleetRouteTable` reports ranked members for each class.

The rate, included minutes and ceiling of each member come from the connected
offer, which is what the operator observed for this account. Usage that the
offer's observation already covers is not counted again, exactly as in
admission. The catalog matches a label-bound offer by both provider and runner label. It supplies the machine size, rounding, plan fee and eligibility. Offers for an unknown machine label stay out of this planner. Callers with complete custom terms may supply their own runner financial model to `balanceFleet`.
`modelledOfferTerms` reads a model as the rate observation an operator
would post for a new offer.

## What is not built

- **Label-routed work is not accounted.** A job that asks for a provider's label
  never passes through relay admission, so it holds no lease: its cost does not
  reach the budget and its slot does not count against the member. Until the
  relay records those jobs from their `workflow_job` events, a route to a paid
  label provider is bounded only by that provider's own spend limit. This must
  be closed before a workflow reads the table for a paid provider.
- **The slip does not name paid label providers.** Routing a class to the
  provider `fleetRouteTable` ranks first is still outstanding. Jobs that run off the box still
  assume its toolchain image and mounts.
- **Host drivers for the sandbox providers** (Agent37, Modal, Boat, Daytona,
  E2B, Lizard, Northflank, Freestyle, Blaxel, Cloudflare Sandbox and Runloop).
  They are modelled and balanced, but the relay
  cannot start a runner on them, so they are not accepted as policy provider
  kinds. Running the Actions runner on any of them is untested. Lizard's
  runners are a label provider and are accepted as the kind `lizard`.
- **A job's own size.** `fleet.machine` compares a job's stated CPU and memory
  need with the machine class, but the relay does not yet state one for a
  routed job, so the check constrains only callers that supply it.
- **Circuit breakers for rented members.** The box daemon marks its own offers
  unhealthy while its host is critically short of CPU, memory, disk or inodes
  (see *Host health* in the runner queue guide). Nothing yet opens a breaker for
  a rented provider after failed launches or slow pickups.
- **Live vendor billing.** The models are published list prices read by hand.
  No provider account, invoice or usage API was exercised.
- **Upgrading the owned hosts through HoBo CD.** The box worker, mesh nodes
  and local runners are Camps of the `hobo-ci-runner-fleet` Bindle; their
  Station Rail approves the `self-hosted` provider, their CD agent registers
  the runner-host realizer, and each agent report carries the host's mesh
  advert, lease and readiness into Camp inventory, so an unready host is
  tainted `NO_PLACE` and a fan-out defers it. Balancing reads the mesh board,
  not that inventory. The agent reads the worker's leases, advert and
  admission marker from the worker's data directory, a local runner's GitHub
  presence from the report its controller writes there, and swaps a
  controller that runs as a process through its daemon's supervisor
  (single-file releases built by `release:build`, staged by their own
  digest and paired with the image of the same version in the fleet's
  Freight). The fleet's promotion does not yet write the Set the agent
  converges, and the release indexes are not published yet; see
  [`deploy/runner-fleet/README.md`](../../packages/ci-gh-actions/deploy/runner-fleet/README.md).

`jog` and `boat` are accepted as policy provider kinds and dispatch through the
existing companion-workflow bridge, with that bridge's limits: trusted private
repositories only.
