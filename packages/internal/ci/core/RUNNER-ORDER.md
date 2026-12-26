# Runner order

A runner order is an ordered list of runner types. A job takes the first one
that can run it now. This file describes the model in
[`src/runner-order/`](src/runner-order/index.ts); the records are in
[`data-models/runner_route.proto`](data-models/runner_route.proto).

## Preference order and economic allocation

Two decisions can apply to a job, and they answer different questions:

| | Preference order | Economic allocation |
| --- | --- | --- |
| Question | Which runner type does the person want tried first? | Which published offer costs least within the budget? |
| Input | The committed `runnerOrder`, walked as written | The account's offers, prices, allowances and budget ([allocation routing](README.md#apply-routing-and-budgets)) |
| Ranks by cost | Never | Yes, under the account's routing strategy |
| Money | Reads the month's spend to pass over a step at its limit; holds nothing | Reserves minutes and money for the winner on a lease |
| Record | `RunnerRouteDecision`, in the route journal | `Lease` |

A runner order is the preference a person writes down: "my machines, then
Blacksmith while it is under $100 this month, then GitHub-hosted". A step's
spend limit moves a job to the next step. It is not a budget, and passing a
step over says nothing about which runner would have been cheapest.

## The pieces

| Piece | What it is | Where |
| --- | --- | --- |
| Runner order | The ordered steps, a retry policy, whether unhealthy runner types are skipped, and the size `auto` means | `RunnerOrder`, `parseRunnerOrder` |
| Relay request | What one relay job allows: for each runner type, the label the job would ask it for | `RunnerRouteRequest`, `relayInputs` |
| Facts | What is true right now: fleet room, machines, minutes used, money spent, tripped runner types | `RouteFacts` |
| Decision | Where the job goes and every step passed over on the way | `RunnerRouteDecision`, `decideRunnerRoute` |

All of it is pure: no clock, network or store. A host gathers the facts and
calls `decideRunnerRoute(order, request, facts)`.

## Steps

| Step | Runs the job on | Label the job asks for |
| --- | --- | --- |
| `fleet` | The HoBo isolated fleet: a one-job runner in a fresh container or sandbox | The fleet label (`hobo`, `hobo-trunk`) |
| `machine` | A connected workstation, or a self-hosted runner registered before HoBo was | The machine's own label |
| `github` | GitHub-hosted runners | A recognised GitHub-hosted label such as `ubuntu-24.04`; `self-hosted` and arbitrary labels are refused on every path, including public repositories and forks |
| `blacksmith`, `depot`, `namespace`, `warpbuild`, `ubicloud`, `boat`, `runs-on`, `starsling`, `monkci`, `runloft`, `latchkey`, `berrybox`, `celesto`, `instabox`, `lizard`, `groundbox`, `checklane`, `avrea`, `luxor`, `flamewill`, `homemade`, `jog`, `heaven`, `tuist` | That provider's runners, brought by the provider's own GitHub App | One of the provider's labels |

Each step appears once. `github` may appear twice, once with a minutes limit
and once without, so "GitHub while under 80% of the included minutes, then
machines, then GitHub regardless" is one order.

Without a committed order, the default is `fleet`, `machine`, `github`.
[HoBo’s CI Station](../../../../apps/ci-platform/README.md) appends all 24 hosted providers to those three steps. An order can contain up to 32 steps.

```json
{
  "steps": [
    { "key": "machine" },
    { "key": "blacksmith", "spendLimitUsd": 100 },
    { "key": "github", "minutesLimitPercent": 80 },
    { "key": "github" }
  ],
  "retry": { "enabled": true, "runner": "other", "max": 1 },
  "autoSizeVcpus": 4
}
```

## What a relay names

A relay names one input per runner type the job may use. A type it leaves
out is never used for that job, whatever the order says, so a workflow cannot
be moved onto capacity its author did not write down. A type the relay names
that the order leaves out is never tried either, and the decision lists it
under `notInOrder`.

An input is a label, or `auto`. `auto` asks for the order's size
(`autoSizeVcpus`, 2 when unset) and becomes the provider's smallest machine
at or above it. When an account restricts hosted labels, only permitted
catalog sizes qualify, regardless of the order of the account's labels.
A provider with no qualifying size is omitted from the resolved inputs.
The first nonempty input for a provider wins. An explicit label outside
the account's list skips that provider, even if a later input says `auto`.

Disconnecting a provider disables all its labels, including those in saved
integrations. Paused integrations and those for another organization do not
contribute labels.

A relay with no inputs at all means every runner type with
a machine at that size; calling `resolveAutoInputs` directly with an empty
map returns an empty map.

The label families in `RUNNER_PROVIDER_CATALOG` include a source and observation date.
Automatic sizing uses Linux x64 except for FlameWill, which runs Linux Arm only.
Name an explicit label for other operating systems or custom profiles.
No `auto` label is ever `ubuntu-latest`.

A bare `runs-on: hobo` resolves the repository's [machine manifest](../../../../apps/cli/CI.md#request-a-machine-with-hobo).
The GitHub adapter resolves references in `definitions.machines` and chooses
the exact workflow job, workflow default, global job or repository default
in that order. The SDK turns compact machine objects and Bindle requirement
labels into the same request. A specified machine enables the catalog walk
unless `runnerOrder.steps` supplies its own order. The compiled order and
existing `runnerOrder.machine` and `runnerOrder.jobMachines` files use the
same wire format. An exact job name replaces the default requirement.
`vcpus` and `memoryGb` are minimums. `arch` and `os` require an exact match.
The catalog translates the request to a native size and label. The walk
checks explicit labels and busy or unhealthy fallbacks against the same
requirement. The provider can impose further restrictions on that exact label.

Select `unknown: "probe"` to request a measurement when a dimension is missing.
Each walk starts at most one probe. The SDK prefers unmeasured targets,
then the eligible target probed least recently. It
waits at most five seconds, then uses a known fallback or refuses the route.
It scopes measurements to the repository, provider and label, caches them for
an hour and throttles failed probes for one minute. A measurement cannot
override a known mismatch. The caller supplies a trusted `MachineDiscovery`
implementation that honors its abort signal. The probe runs separately
from the original job. A probe cannot register a runner or claim that job.

See [provider checks and machine selection](../../../../apps/cli/CI.md#check-a-runner-before-enqueueing)
for CLI examples, policy sources and the difference between a native label
and the nested workflow bridge.

## The walk

Steps are tried top to bottom. A step is passed over, with a reason, when:

| Reason | Meaning |
| --- | --- |
| `not_configured` | The relay did not name this runner type, or `auto` had no label at the requested size |
| `public_repository` | A personal machine cannot take a public job |
| `provider_access` | The named repository lacks verified access to this provider or the run is ineligible |
| `machine_mismatch` | A measured or published dimension fails a requirement |
| `machine_unknown` | A required dimension is unknown and unavailable for discovery |
| `machine_probe` | HoBo flagged a target for discovery. Look at the label in the skip detail |
| `fork_pull_request` | A machine or hosted provider never takes a run whose head is a fork |
| `needs_isolation` | The repository is public or the run comes from a fork, and the fleet is not set up to isolate such jobs |
| `no_size` | An unresolved `auto` label reached a step |
| `too_many_labels` | A fleet, GitHub or provider step was given more than one label |
| `not_provider_label` | The label is not one of this provider's |
| `minutes_limit` | The account has used the step's share of its included Actions minutes |
| `minutes_runway` | The step's share of included minutes would run out within two hours at the measured burn |
| `spend_limit` | The account has spent the step's monthly limit at this provider |
| `provider_unhealthy` | This runner type has stopped starting jobs |
| `fleet_off` | The fleet does not serve this repository |
| `fleet_full` | The fleet has no room right now |
| `no_machine` | No online machine has the labels |
| `machine_not_shared` | Machines fit, but none is shared with whoever started the run |
| `machine_paused` | The machines that would take it are paused |
| `machine_full` | The machines that would take it are all busy |

These limits are routing preferences, not billing enforcement. When a
step sets a minutes or spend limit, a missing minutes or spend measurement
blocks that step (fail closed): unknown usage is not treated as under the
limit. Steps without a limit are unaffected by a missing measurement. A
provided minutes measurement with no included minutes denies the limited
step; otherwise a measured limit or runway refusal is enforced by the walk.

## When no step takes the job

1. A step that would have taken the job but is busy (`fleet_full`,
   `machine_full`) is waited on. The outcome is `waiting`, the job is given
   that step's label and queues on GitHub as it would on any self-hosted
   runner. The first busy step in the order wins.
2. Otherwise a hosted runner type passed over only as `provider_unhealthy`
   takes the job after all (`unhealthyFallback`). A slow runner beats no
   runner.
3. Otherwise the outcome is `none` and `reason` is one sentence a person can
   act on. The decision fails with it instead of leaving a job queued for a
   runner that will never come.

## Job receipts

`jobReceipt` ([`src/runner-order/receipt.ts`](src/runner-order/receipt.ts))
joins one journaled decision to what the relay later learned about the job. It
is pure and changes nothing. Each part stays in its own field:

| Field | What it states | Comes from |
| --- | --- | --- |
| `decision` | The runner that won, or the refusal, and every step passed over | The route journal (preference order) |
| `run` | How long the job waited and ran | The routed job in the stored run attempt |
| `reservation` | Minutes and money held for the job | Its lease (economic allocation) |
| `estimate` | The run time at the list price of the label it ran on: the lease's when there is one, else the decision's. `vendor-list` is a price the vendor prints; `modeled` is one HoBo derived | The run time and the dated list prices |
| `observedUsage` | Money recorded against the job after it ran, plus the minutes the relay recorded. `estimated` is HoBo's own settlement; `provider-final` is money the provider confirmed | The settled lease |
| `reconciliation` | `within-reservation` or `over-reservation`, with the distance in minutes and money, and the money's distance from the estimate | Only `provider-final` usage |

A part that is not known is `{ "status": "unknown", "reason": "..." }`; it is
never zero and never filled from another part. So a reservation is not reported
as a charge, HoBo's own settlement is not reported as a bill, and a label with
no list price is reported as unmetered. An overrun can appear long after the
job finished, when the provider's final usage replaces HoBo's estimate.

The decision is made by the job that asked for a runner. The receipt describes
the job that then ran on it: the one that names the asking job in `needs`, or,
because GitHub's job webhooks leave `needs` out, the only job in the attempt
with the chosen label that was queued after the decision. `run.matchedBy` says
which. A label match is an inference: a job that names the same label itself,
without asking the order, can fit it too. When several jobs or decisions share
the label, when not every decision of the attempt could be read, or when several
reservations fit, none is picked. A lease made for the job shows as its
reservation, but its host and usage count only once its runner was seen running
the job.

The hosted price list covers the hosted providers' labels. It has no entry for
a machine, or for a GitHub-hosted label, whose minutes come out of the plan's
included minutes first. Those labels are unmetered here, which does not mean
free.

The estimate leaves out free allowances and credits, and hosts are often billed
in whole minutes, so a small `overEstimateMicros` is normal and does not change
the status. Minutes are the relay's own record even when the money is
`provider-final`; they are `null` when none were recorded. Minutes over the
reservation count as over it even when included minutes paid for them.

## Machines

A machine is someone's computer, so the rules are about whose jobs it runs
before they are about speed (`chooseMachine`):

- It must be online, hold every label the relay asked for (case ignored),
  and, when it was registered on one repository, be asked by that repository.
  Its owner must still be able to read the repository on GitHub.
- Shared with `only_me`, it takes a job only when its owner both started and
  triggered the run. That leaves out bots, schedules and someone else's
  re-run.
- Shared with `anyone`, it may run another person's job.
- It must be unpaused and have a free slot.

Among the machines left, the starter's own come first, then whichever was
picked longest ago.

## Provider health

A hosted provider brings its own runner, and nothing reports when that stops
working: the label is still valid and the job just waits. So the record is
kept from the outside (`recordProviderOutcome`). A job with no runner ten
minutes after it queued is a miss. Three misses in a row inside thirty
minutes trip the runner type. After ten minutes one job is let through as a
trial; a missed trial doubles the wait, up to an hour; any job that gets a
runner clears the record. `skipUnhealthy: false` turns the skipping off.

## Retries

A routed job is run again only when the failure was not its own doing
(`retryKind`): the runner never reached a step (`runner_start`), the machine
disconnected while the job was on it (`machine_lost`), or GitHub reported
losing the runner (`runner_lost`). A failing test is never retried here.

The policy's `runner` decides where the retry goes: `same` puts the failed
step first, `other` puts it last, `any` leaves the order as written. An
unknown retry target refuses the retry. A run is retried at most `max` times
(1 or 2), an account at most 100 times a day, and a run with more than one
relay is left alone.

## What is not here

- The hosts. `answerRelayJob` ([RELAY-JOB.md](RELAY-JOB.md)) gathers the
  facts and journals the decision for a job HoBo CI decides for; the walk here
  stays pure. Routing happens in HoBo CI, never in a workflow: a workflow only
  sets `runs-on` to a HoBo label, and HoBo CI routes the job when it claims it.
  No claim path calls the walk for a fleet job yet.
- Billing reads. `MinutesUsage` and the monthly spend are inputs. They are
  filled by `LedgerSpendReader` ([`src/runner-order/spend.ts`](src/runner-order/spend.ts))
  and by `GithubMinutesReader` in `@hobo/ci-gh-actions`; when a reader cannot
  answer, a step with a limit is passed over.
- Prices. The financial models and the dated list prices
  (`HOSTED_LIST_PRICES`) are in `@hobo/ci-runner-catalog`
  (`src/runner-financial-catalog.ts`).

What each RelayRunner claim reached is on the generated
[parity scorecard](../../../../docs/ci/parity-scorecard.md) (ADR-0183).

## Gates

- Protobuf: `data-models/runner_route.proto`, generated into
  `src/_generated/runner_route_pb.ts` (`pnpm run codegen:check`).
- CUE: `data-models/runner_route.cue`, with fixtures under
  `data-models/fixtures/runner_route/`. `@hobo/ci-runner-catalog`'s
  `test/runner-order-catalog.test.ts`
  fails when the skip reasons or the hosted providers in CUE and in code
  differ.
- Tests: `test/runner-order-*.test.ts` here, with the catalog's order walk in
  `@hobo/ci-runner-catalog`'s `test/runner-order-*.test.ts`.
