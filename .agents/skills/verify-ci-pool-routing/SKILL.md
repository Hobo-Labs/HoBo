---
name: verify-ci-pool-routing
description: Verify HoBo CI pool routing — which self-hosted pool a job goes to, its share by free slots, and when it falls back to GitHub-hosted — plus one regression property per past routing or fleet bug.
---

# CI pool routing

**Property:** A job goes to a self-hosted pool whenever an admitted pool has a free slot, and to GitHub-hosted `ubuntu-24.04` only when none does. A pool is *proven* when it is healthy, or quiet (no job on record) with an idle registered runner on the runners page; *probational* when it is degraded, or quiet with no runner listed, and its traffic sample admits it; *excluded* when it is down or sampled out. Proven pools are chosen first; probational pools only when no proven pool has a free slot. Within the chosen standing no pool has priority: each holds exactly as many tickets as free slots, so its chance equals its share of free slots and every pool with a slot has a nonzero chance. A pick never exceeds a pool's free slots, a label observed twice counts once (worst standing, fewest slots), and `route: boat` routes exactly like `auto`.

**Why:** Routing decides where every merge group runs. Past bugs sent runs to fleets that never picked jobs up, to Boat `ref-*` runners that failed at setup, to GitHub-hosted while self-hosted capacity sat idle, and (4b6fabb07) sent every merge group to `ubuntu-24.04` because a quiet fleet counted as unproven and took no share.

**Review baseline:** `648d686e7` plus this skill's commit and the routing fix of #3466. PASS for the stated bounds, the generated real-code properties, the Z3 obligations, and every deliberately broken model, proof and code variant below.

## Covered code

- `scripts/ci/pool-routing.mts` (`poolStanding`, `eligiblePools`, `ticketFor`, `ticketOwner`, `choosePool`, `drawFor`, `normalizeRouteRequest`, `usableSlots`): the pure selection engine, deterministic given the draw.
- `scripts/ci/route-runner.mts` (`selfHostedLadder`, `observeSelfHostedPools`, `decideAmongPools`, `divertSaturatedPrBatch`, `pickEqualCapacityPool`, the merge-group probe): the adapter that turns queue and runner-page reads into pool observations.
- `scripts/ci/runner-routing.mts` (`poolHealth`, `takingJobs`, `runningJobs`, `trafficSample`): the observations the adapter feeds the engine.
- `scripts/test/pool-routing.property.test.ts`, `scripts/test/routing-regressions.property.test.ts`, `scripts/test/equal-capacity-routing.test.ts`
- `scripts/test/fixtures/pool-routing-counterexamples.json`: every TLC counterexample of the mutated models.

## Run

From the repository root after installing workspace dependencies:

```sh
bash scripts/verify-state-machine.sh .agents/skills/verify-ci-pool-routing
```

It runs the Z3 proof and its mutations (`tests/proof.mts`), the generated properties (`tests/properties.mts`), eleven mutated models whose counterexamples are replayed against the engine (`tests/mutations.mts`), the regression harness (`tests/regressions.mts`), and TLC 1.7.4 on `models/PoolRouting.tla`. Set `TLA2TOOLS`, `BUDGET_Z3_PYTHONPATH` (z3-solver 4.15.4) and Java 11+ as for the other verify skills. `pnpm run verify:state-machines` includes it automatically. Temporal liveness takes about five minutes of CPU, so it is not in PR CI (`verify-state-machine.sh` runs everything under `models/`). Run it on demand with `TLA2TOOLS` set: `node --experimental-strip-types .agents/skills/verify-ci-pool-routing/liveness/run.mts`. There is no scheduled workflow: CI refuses a workflow outside its approved set, so a nightly run needs a job added to `hobo-ci.yml` and its gate plan, which this change does not do. To refresh the counterexample fixture after a model change, run `POOL_ROUTING_WRITE_COUNTEREXAMPLES=1 node --import tsx .agents/skills/verify-ci-pool-routing/tests/mutations.mts`.

## What is proven, bounded-checked, and only tested

**Proven (Z3, unbounded, exact integers and reals):** 19 obligations in `proof/pool_routing_induction.py`, for any number of pools by induction over the prefix sums: weights are nonnegative and zero exactly for excluded or slotless pools; prefix sums are monotone; the least pool whose prefix exceeds a ticket owns it, no earlier pool does, and it has a free slot and is admitted; pool *k* owns exactly its weight in tickets (so share is proportional and nonzero for every eligible pool); total zero iff no capacity; a draw in [0, 1) yields a ticket inside the total; no ticket reaches a probational pool while a proven pool has a slot; a down pool is excluded; a quiet pool with an idle runner is proven; probational admission matches the sample; pick, finish and an observed change preserve capacity accounting; merging duplicate labels keeps the worst standing and fewest slots. These are proofs about the engine's *arithmetic*, transcribed by hand; they are not a machine-checked refinement of the TypeScript.

**Bounded-checked (TLC):** `PoolRouting.tla` with the four pools Agent37, Boat, box and hobo-trunk, one slot each (`Cap = 1`; 50,625 distinct states, under a minute with one worker), five observations per pool (healthy, quiet with an idle runner, sampled in, sampled out, down; a degraded pool and a quiet pool with no runner listed behave identically once sampled, so the model keeps one value per sample outcome and the replay tries both) that flip between picks, capacity changes, job finishes and arrivals. Every reachable state satisfies TypeOK, NeverExcluded, PickedFreeSlot, ProvenFirst, WithinCapacity, HostedOnlyWhenNoCapacity, SelfHostedWhenCapacity, BoatIsAuto, BatchIsAuto (a saturated PR batch's diversion routes exactly like auto), IdleRegisteredEligible (#3466: a quiet pool listing an idle runner can be chosen), DownGetsNothing, ProportionalShare, NonzeroChance and Placeable. A job's arrival and placement are one atomic Pick, so liveness ("a job gets a self-hosted pool whenever capacity exists") is checked as safety: Placeable says a Pick is always enabled and always places the job, and SelfHostedWhenCapacity says that placement is self-hosted whenever any admitted pool has a slot. The PR CI model checks no temporal property; the temporal ones are below. Larger capacities and more pools are not checked.

**Bounded-checked, temporal (TLC, on demand, not PR CI):** `liveness/PoolRoutingLiveness.tla` reuses the PoolRouting engine with a waiting job: jobs arrive, wait, and are placed later while observations flip, capacity changes and jobs finish. It checks `Placed` (every arriving job is eventually placed) and `EligibleServed` (a pool that is infinitely often eligible, in the tier in use with a free slot while a job waits, is infinitely often served) under weak fairness of arrival, placement and finishing, and strong fairness of placement on each pool (the model of a fair, uniform draw). Bounds: three pools (Boat, box, hobo-trunk), one slot each, 6,750 distinct states, about 4 minutes of CPU. Two slots or four pools did not finish in reasonable time under load, so the bound is deliberately small. The mutants `drop-box` and `unproven-zero` must violate it. The strong-fairness assumption is not proven for the real hash: that FNV-1a of run ids spreads uniformly is tested statistically.

**Only tested (fast-check, seed 2303, 400 runs per property unless noted):** that `choosePool` equals the model's `Choose` for every generated observation set and draw; that the engine satisfies every model invariant across generated sequences of flips, capacity changes, finishes and picks; that `route-runner.mts` turns reads into the right observations; that the FNV-1a draw spreads real run ids close to free-slot shares (statistical); and the regression properties below. Uniformity of the hash, GitHub's runner and queue APIs, and the health signals' feedback loop (traffic producing proof) are not modeled.

## Mutations (each must produce a counterexample)

TLC stops at the first violated invariant, so `tests/mutations.mts` accepts a short list per mutation; the table names the intended one.

| Mutation | Where | Breaks |
| --- | --- | --- |
| admit-down | TLA, Z3 | NeverExcluded |
| admit-sampled-out | TLA | NeverExcluded |
| unproven-zero (4b6fabb07's rule) | TLA, Z3 | SelfHostedWhenCapacity / HostedOnlyWhenNoCapacity |
| probational-equal | TLA, Z3 | ProvenFirst |
| priority | TLA | ProportionalShare |
| boat-pin | TLA | BoatIsAuto |
| double-count | TLA | ProportionalShare |
| off-by-one | TLA, Z3 | PickedFreeSlot |
| drop-box | TLA | NonzeroChance / SelfHostedWhenCapacity |
| no-decrement | TLA, Z3 | WithinCapacity |
| batch-ladder (a saturated PR batch walks a priority ladder) | TLA | BatchIsAuto |
| drop-box, unproven-zero | TLA liveness (on demand) | EligibleServed |
| merge-best | Z3 | label merge |

Every TLC counterexample's last state is replayed against `choosePool` from the fixture; the engine satisfies the invariant the mutant broke. A `no-clamp` proof mutation was dropped: under exact reals `floor(draw × total) < total` already holds for `draw < 1`, so removing the clamp yields no counterexample; the clamp guards float rounding and is covered by the `ticketFor` edge-case property.

## Regression properties

Each property in `scripts/test/routing-regressions.property.test.ts` names the bug and its fix. `tests/regressions.mts` copies the routing code to `.cache/`, puts the pre-fix behaviour back with an exact edit, and requires that property (and only it) to fail, after the unmodified copy passes.

| ID | Fix | Bug the property prevents |
| --- | --- | --- |
| R01 | #1824 | runs sent to a fleet no runner was seen taking a job from |
| R02 | #1824 | a fleet that took minutes to pick a job up still looked available |
| R03 | #1987 | no fallback when the fleet stopped taking jobs but few were queued |
| R04 | #1804 | stale held jobs (queued for days) kept a label refused forever |
| R05 | #3363 | phantom in-flight drains: finished jobs counted as running, so pools looked full |
| R06 | #3369 | runs kept going to a pool with a job stranded past the limit |
| R07 | #3391 | merge groups routed to Boat `ref-*` runners that failed at setup, and were evicted |
| R08 | #3391 | idle Boat `ref-*` runners that failed at setup kept being chosen |
| R09 | 4b6fabb07 | merge groups pinned to failing Boat by a `boat` route or pin |
| R10 | #3358 | GitHub-hosted fallback while self-hosted capacity sat idle |
| R11 | #3358 | stale prepaid wallet evidence admitted a metered pool |
| R12 | #1972 | an expired routing slip still decided the route |
| R13 | HOB-23 | a label observed twice doubled its share (found by the model) |
| R14 | HOB-23 | a pool listed as both peer and external candidate doubled its share |
| R15 | #3466 | every merge group went to `ubuntu-24.04` while a quiet fleet sat idle (4b6fabb07) |
| R16 | #3466 | hobo-trunk, hobo, the box and Agent37 got zero share of a quiet fleet (4b6fabb07) |
| R17 | HOB-23 | a saturated PR batch walked a priority ladder (trunk, hobo, Agent37 overflow, external) instead of sharing by free slots |
| R18 | #3466 | an unreadable runner page (route token without permission) scored hobo and hobo-trunk at zero slots, so merge groups went hosted |

## Known gaps

- `main-gate-workspace-shards.test.ts` and `routing-replay.test.ts` broke on 4b6fabb07 and were repaired by #3466's test hunks; they are ordinary tests, not properties.
- The model's `batch` mode is the same engine call as `auto`; that `divertSaturatedPrBatch` really calls the engine is tested (R17), not model-checked.
- The adapter's observations (`poolHealth`, `takingJobs`, runner-page parsing) are tested, not proven.
- TLC bounds: four pools, one slot each.
- The draw's uniformity is a statistical test, not a proof.

## Keep in sync

Inspect changes to the covered files since the review baseline, including uncommitted changes. Update the model, proof and properties for intentional behaviour changes, regenerate the counterexample fixture, add a regression property (with a reverting edit in `tests/regressions.mts`) for every routing bug fixed, rerun the check, and advance the baseline only after confirming correspondence. Use `/maintain-formal-verification-skill`.
