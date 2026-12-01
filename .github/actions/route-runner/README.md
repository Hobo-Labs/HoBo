# Route runners

The first job of every routed workflow. It picks the runner label the run's
jobs ask for: the hobo fleet, an enrolled local box, or GitHub-hosted. The
action never fails. When the script cannot run, GitHub-hosted is chosen,
because this step is running there.

## What decides

1. **The routing slip** ([ADR-0181](../../../docs/design/adr/routing-slips.md)). The
   box relay writes it to `refs/hobo/routing-slip`. The script reads it with
   the job's own token and `contents: read`: `GET /git/ref`, then
   `GET /git/commits`, three seconds in all. A call GitHub answers with
   429 or a 5xx, or drops, is tried up to three times in all inside those
   three seconds, after GitHub's `Retry-After` when it fits, else after
   250 ms and then 500 ms; any other answer is final. A slip that has not expired,
   names this repository and names only labels in
   `runnerRouting.labels` decides the run's class (`pr`, `fork` or `trunk`).
2. **The queue rule**, when there is no usable slip. It reads GitHub's queue
   as before slips, and a `hobo-ci-route-fallback` warning says why.

The box's issuer computes each class's reason from `fleetVerdict` on its
local fleet view:

| Verdict | Slip reason | Route |
|---|---|---|
| `OPEN` | `fleet-open` | the fleet |
| `BUSY` | `fleet-busy` | the fleet. A box that is only busy is never refused (R4) |
| `NO_MEMBER` | `no-node` | refused: the local box when enrolled, else GitHub-hosted |
| `NO_CAPACITY` | `no-capacity` | refused, the same way |

There is no verdict fetch from the route job, and no repository variable,
input or environment variable carries routing. The slip carries no slot
count, so shard planning reads none from it.

## Capacity order for batches

Merge groups of `hobo-ci.yml` and `release-hobo.yml`, and same-repository pull
request batches that find GitHub-hosted runners saturated, take the first rung
with idle capacity:

1. `hobo-trunk` (merge groups; pull requests only with `runnerRouting.box.trunkLend`).
2. `hobo`, when an online runner is idle on the runner page or the queue shows
   it picking jobs up, and the pool is not saturated.
3. The enabled external capacity in `.hobo/ci.json`
   (`runnerRouting.externalPools` and every `integrations` entry), the one with
   the most idle runners first, then the one with the most prepaid minutes left.
   An on-demand pool in `runnerRouting.externalPools` (Agent37 provisions one
   runner per queued job, up to `maxRunners`) is always capped by its open
   slots: `maxRunners` minus the jobs waiting for its label and the jobs
   running on it, read from the Actions jobs API the route token can read. A
   job whose status is not `completed` counts as running. A recent pickup does
   not lift the cap: with no slot open the pool gets nothing. An open slot is
   a coarse admission gate, not a reservation for the batch: one admission
   sends every job of the batch that takes its runner from the route output to
   the pool. While GitHub-hosted is saturated, an open slot counts as capacity
   without an idle registered runner or a recent pickup. The runner list needs
   `administration: read`, which the route job's token lacks, so on-demand
   slots are what keep a saturated batch off `ubuntu-24.04`. A pool with a job
   waiting past `runnerRouting.queue.maxWaitSeconds`, a slow pickup in the last
   hour, an unreadable job queue, or every slot held gets no batch. Verified
   idle runners rank above on-demand slots.
4. `ubuntu-24.04`, after the repository is verified public.

A fork never receives a fleet or external label.

Any other run the queue rule sends away from the fleet (refusedBy `queue`)
takes rung 3 before `ubuntu-24.04`: the eligible external capacity with the
most idle runners, under the same prepaid rules. The on-demand Agent37 pool
qualifies there with a recent pickup and an open slot under the same cap. This
rung prefers the prepaid Agent37 pool even when GitHub-hosted is idle, because
the health monitor's H8 signal counts `ubuntu-24.04` minutes against its
paid-minute budget. Its route notice keeps refusedBy `queue` and names the
external tier and runner.

The route job spends only prepaid capacity. `EXTERNAL_PROVIDER_SPEND` in
`scripts/ci/route-runner.mts` records how each provider is paid:

| Provider | Paid by | Eligible when |
|---|---|---|
| `agent37` | prepaid wallet | it has idle capacity, unless a balance reader reports it spent |
| `jog` | prepaid credits | as above, on private repositories only |
| `boat`, `blacksmith`, `depot` | usage billed after the fact past included minutes | a balance reader reports at least one prepaid or included minute left, read within three hours |

The balance reader (`PrepaidObserver`) is installed by a trusted host. The
standalone action has none, so metered providers are skipped with a
`hobo-ci-prepaid-refusal` warning that names the provider and why
(`unverified`, `exhausted`, `stale`, `observer-failed`, `public-repository`).
A Boat dispatch (`route: boat`) needs the same verified balance.
`scripts/test/runner-integrations-enabled.test.ts` keeps every committed
integration enabled.

## Nothing installed

The script runs from a sparse checkout with Node only. It imports
`scripts/ci/runner-routing.mts` and nothing else, and no package source, so a
rename inside a package cannot stop it. Every routed workflow checks out:

```text
.github/actions/route-runner
scripts/ci/route-runner.mts
scripts/ci/runner-routing.mts
.hobo/ci.json
```

A checkout at the trusted routing base (`.ci-trusted`) runs the base
revision's script. A base from before the fleet consolidation still imports
`packages/ci/src/fleet-overflow.ts`, so those checkouts also list that path;
at a base without the file the line checks out nothing.

`scripts/test/route-runner.test.ts` checks each routed workflow against the
files the script loads, and runs the script from a copy of only those files.

## Retired variables

`scripts/lint-actions.ts` refuses, in every workflow, action and installable
template, any repository variable whose name starts with `HOBO_CI_`, and every name on
ADR-0181's routing list as an input, output or environment variable. Whole
families count as routing: every `HOBO_CI_FLEET_*` and `HOBO_CI_LOCAL_*` name,
and the NATS and mesh settings of the retired relay mesh. The retired names
themselves are listed once, in `runnerRouting.retiredVariables` of
`.hobo/ci.json`, which the relay deletes at cutover. The devcontainer passes
none of them through.
