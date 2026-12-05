---
name: verify-ci-pool-routing
description: Verify HoBo CI pool routing — which self-hosted pool a job goes to, its share by free slots, and when it falls back to GitHub-hosted — plus one regression property per past routing or fleet bug.
---

# CI pool routing

**Property:** After paid and unclassified pools without a matching funding claim are excluded, a job goes to a self-hosted pool whenever an admitted pool has a free slot, and to GitHub-hosted `ubuntu-24.04` only when none does. A pool is *proven* when it is healthy, or quiet (no job on record) with an idle registered runner on the runners page (or, for an on-demand metered pool, a pickup the provider ledger saw within 26 hours); *probational* when it is degraded and its traffic sample admits it; *excluded* when it is down, sampled out, or quiet with no evidence at all. Pools are first restricted to the cheapest price class with a free slot (free self-hosted fleet and box before prepaid Agent37, Boat, Blacksmith and Depot), never a dearer class to save time. Within the class, proven pools are chosen first; probational pools only when no proven pool has a free slot. Among those, pools with a fresh completion estimate come first and only the ones with the least estimated completion (start wait plus run time) stay. Within what is left no pool has priority: each holds exactly as many tickets as free slots, so its chance equals its share of free slots and every pool with a slot has a nonzero chance. A pick never exceeds a pool's free slots, a label observed twice counts once (worst standing, fewest slots), and an unsupported `route: boat` is refused. Paid and unclassified external capacity is excluded until a scoped funding claim authorizes its exact runner. Only declared pools enter selection (R33).

**Why:** Routing decides where every merge group runs. Past bugs sent runs to fleets that never picked jobs up, to Boat `ref-*` runners that failed at setup, to GitHub-hosted while self-hosted capacity sat idle, and (4b6fabb07) sent every merge group to `ubuntu-24.04` because a quiet fleet counted as unproven and took no share.

For a merge-group batch, the adapter subtracts claims from available slots and excludes pools that cannot absorb demand from concurrent batches within two waves, whether GitHub-hosted is idle or busy. For a saturated PR diversion, the adapter prefers the observations' unclaimed slots when any are admissible. The engine's free-slot property applies to the selected observations; these adapter rules are tested, not model-checked.

**Review baseline:** `dc55cff6d20f26b71d64f412d4ae7562b71d4e74`. PASS for the stated bounds, the generated real-code properties, the Z3 obligations, and every deliberately broken model, proof and code variant below. The batch-fit adapter rule added since the prior baseline is covered by R27, R31 and the batch tests, not by the engine models.

## Covered code

- `packages/ci/core/src/pool-authorization.ts`: excludes paid and unclassified pools without a claim for the exact runner; an Oracle law and R32 test this boundary. The TLA models assume this filtering has already happened.
- `scripts/ci/pool-routing.mts` (`poolStanding`, `eligiblePools`, `ticketFor`, `ticketOwner`, `choosePool`, `drawFor`, `usableSlots`): the pure selection engine, deterministic given the draw.
- `scripts/ci/route-runner.mts` (`selfHostedLadder`, `observeSelfHostedPools`, `decideAmongPools`, `divertSaturatedPrBatch`, `pickEqualCapacityPool`, the merge-group probe): the adapter that turns queue and runner-page reads into pool observations.
- `scripts/ci/runner-routing.mts` (`poolHealth`, `takingJobs`, `runningJobs`, `trafficSample`): the observations the adapter feeds the engine.
- `scripts/ci/pool-routing.mts` (`jobEligible`, `eligibleJobs`, `pickJob`, `JOB_MATCHERS`, `starvedWithCapacity`) and `scripts/ci/pick-job.mts`: the job matcher every pool controller calls. It replaces the hand-written jq filters of the box local-runner, `boat-overflow.sh` and the Agent37 controller. The controllers are box-side scripts outside this repository; see Controllers below.
- `scripts/test/job-matcher.property.test.ts`, `scripts/test/pool-routing.property.test.ts`, `scripts/test/routing-regressions.property.test.ts`, `scripts/test/equal-capacity-routing.test.ts`
- `scripts/test/fixtures/pool-routing-counterexamples.json`: every TLC counterexample of the mutated models.

## Run

From the repository root after installing workspace dependencies:

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-ci-pool-routing
```

It runs the Z3 proof and its mutations (`tests/proof.mts`), the generated properties (`tests/properties.mts`), twelve mutated PoolRouting models whose counterexamples are replayed against the engine (`tests/mutations.mts`), the regression harness (`tests/regressions.mts`), the 15 mutants of the health, metered and completion models (`tests/model-mutations.mts`), and TLC 1.7.4 on every model under `models/`. Both mutant runners start up to `FORMAL_MODEL_JOBS` TLC runs at a time (default 2, the same bound `state-machine.sh` uses for the models), each in its own directory with its own `-metadir` and Java temporary directory, and report in a fixed order; `support/tlc.mts` holds the shared runner. The whole check takes about four minutes of CPU and about three minutes on a 4-vCPU machine with its other three cores busy (about eight before the per-state rewrites of `CompletionRouting` and `PoolRouting` and the parallel runs), well under CI's 900-second skill limit. Before they replaced the previous definitions, TLC checked both rewrites equal to them in every reachable state of every mutation; for the two PoolRouting mutants whose state space is unbounded (`no-decrement`, `matcher-always-empty`), `Weight` was compared over every observation and free count from -3 to 3 instead, since it reads nothing else. Health recovery (`Recovers`) is on demand: run TLC on `models/PoolHealth.tla` with `liveness/PoolHealthLiveness.cfg`. Set `TLA2TOOLS`, `BUDGET_Z3_PYTHONPATH` (z3-solver 4.15.4) and Java 11+ as for the other verify skills. `pnpm run verify:state-machines` includes it automatically. Temporal liveness takes about five minutes of CPU, so it is not in PR CI (`scripts/checks/state-machine.sh` runs everything under `models/`). Run it on demand with `TLA2TOOLS` set: `node --experimental-strip-types .agents/skills/verify-ci-pool-routing/liveness/run.mts`. There is no scheduled workflow: CI refuses a workflow outside its approved set, so a nightly run needs a job added to `hobo-ci.yml` and its gate plan, which this change does not do. To refresh the counterexample fixture after a model change, run `POOL_ROUTING_WRITE_COUNTEREXAMPLES=1 node --import tsx .agents/skills/verify-ci-pool-routing/tests/mutations.mts`.

## What is proven, bounded-checked, and only tested

**Proven (Z3, unbounded, exact integers and reals):** 29 obligations in `proof/pool_routing_induction.py`, for any number of pools by induction over the prefix sums: weights are nonnegative and zero exactly for excluded or slotless pools; prefix sums are monotone; the least pool whose prefix exceeds a ticket owns it, no earlier pool does, and it has a free slot and is admitted; pool *k* owns exactly its weight in tickets (so share is proportional and nonzero for every eligible pool); total zero iff no capacity; a draw in [0, 1) yields a ticket inside the total; no ticket reaches a probational pool while a proven pool has a slot; a down pool is excluded; a quiet pool with an idle runner is proven; a quiet pool with no runner listed is excluded; probational admission matches the sample for a degraded pool; no ticket reaches a prepaid pool while a free pool has an admitted slot; the health classifier sends an unreadable queue, a stale ledger and a job stuck past the limit to down, is healthy only with a timely pickup, never improves on worse evidence and never reaches healthy without a new timely pickup; a metered pool has no capacity without included minutes and never more than `maxConcurrency`; a completion estimate grows with run time and is at least start wait plus run; pick, finish and an observed change preserve capacity accounting; merging duplicate labels keeps the worst standing and fewest slots. These are proofs about the engine's *arithmetic*, transcribed by hand; they are not a machine-checked refinement of the TypeScript.

**Bounded-checked (TLC):** `PoolRouting.tla` with the four pools Agent37, Boat, box and hobo-trunk, one slot each (`Cap = 1`), five observations per pool (healthy, quiet with an idle runner, degraded and sampled in, sampled out or quiet with no runner listed (both excluded, and the replay tries both), down) that flip between picks, capacity changes, job finishes and arrivals. Agent37 and Boat are prepaid, the box and hobo-trunk free (101,250 distinct states, about 70 s; `Weight` computes the engine's cheapest class and tier once per state). Every reachable state satisfies TypeOK, NeverExcluded, PriceClassKept (no pick in a dearer class than the cheapest with an admitted slot), PickedFreeSlot, ProvenFirst (within the class), WithinCapacity, HostedOnlyWhenNoCapacity, SelfHostedWhenCapacity, BatchIsAuto (a saturated PR batch's diversion routes exactly like auto), IdleRegisteredEligible (#3466: a quiet pool listing an idle runner can be chosen), DownGetsNothing, ProportionalShare, NonzeroChance and Placeable. A job's arrival and placement are one atomic Pick, so liveness ("a job gets a self-hosted pool whenever capacity exists") is checked as safety: Placeable says a Pick is always enabled and always places the job, and SelfHostedWhenCapacity says that placement is self-hosted whenever any admitted pool has a slot. The PR CI model checks no temporal property; the temporal ones are below. Larger capacities and more pools are not checked.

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
| double-count | TLA | ProportionalShare |
| off-by-one | TLA, Z3 | PickedFreeSlot |
| drop-box | TLA | NonzeroChance / SelfHostedWhenCapacity |
| no-decrement | TLA, Z3 | WithinCapacity |
| batch-ladder (a saturated PR batch walks a priority ladder) | TLA | BatchIsAuto |
| matcher-always-empty (a pool's job matcher matches nothing, the local-runner jq quoting bug) | TLA | WorkConservation |
| drop-box, unproven-zero | TLA liveness (on demand) | EligibleServed |
| merge-best | Z3 | label merge |
| cross-class (a faster dearer pool wins) | TLA, Z3 | PriceClassKept |
| no-evidence-admitted, stale-as-fresh, timeout-ignored, ignore-ledger, ignore-run | Z3 | evidence, classifier, metered and estimate obligations |
| ignore-ledger, stale-fresh, metered-first, no-concurrency-cap | TLA `MeteredPools` | EmptyLedgerGetsNothing, StaleIsDown, ProportionalShare, WithinConcurrency |
| stale-as-fresh, down-with-capacity, timeout-ignored, unreadable-as-healthy, refusals-ignored, no-evidence-admitted | TLA `PoolHealth` | NoAssignmentWithoutEvidence, UnhealthyZeroCapacity, StaleOrUnreadableZero, SlotsMatchSpec |
| ignore-run, ignore-wait, cross-class, stale-as-fresh, priority | TLA `CompletionRouting` | ChosenMinimal, PriceClassKept, FreshFirst, TieShare |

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
| R09 | 4b6fabb07 | an unsupported `boat` route selected a failing Boat pool |
| R10 | #3358 | GitHub-hosted fallback while self-hosted capacity sat idle |
| R11 | #3358 | stale prepaid wallet evidence admitted a metered pool |
| R12 | #1972 | an expired routing slip still decided the route |
| R13 | HOB-23 | a label observed twice doubled its share (found by the model) |
| R14 | HOB-23 | a pool listed as both peer and external candidate doubled its share |
| R15 | #3466 | every merge group went to `ubuntu-24.04` while a quiet fleet sat idle (4b6fabb07) |
| R16 | #3466 | hobo-trunk, hobo, the box and Agent37 got zero share of a quiet fleet (4b6fabb07) |
| R17 | HOB-23 | a saturated PR batch walked a priority ladder (trunk, hobo, Agent37 overflow, external) instead of sharing by free slots |
| R19 | HOB-23 | the box local-runner's jq `test()` had unescaped quotes, bash split the command, and every scan matched nothing from 5:34 to 14:46 CST on 2026-12-03 while the pool had free capacity and 148 single-label ubuntu-24.04 jobs waited up to 31 minutes |
| R20 | HOB-23 | a pool idle with capacity beside eligible queued work raised no alert |
| R18 | #3466 | an unreadable runner page (route token without permission) scored hobo and hobo-trunk at zero slots, so merge groups went hosted |
| R21 | HOB-23 | a metered pool (Blacksmith, Depot) could take jobs past its included minutes |
| R22 | HOB-23 | Boat start-cap exhaustion: a down pool still counted its listed idle runners |
| R28 | #3501 | a rate-limited repository read (403) left the PR-batch and merge-group routes with no public-compute evidence, so the required route job failed instead of using `ubuntu-24.04`; a throttled read now falls back to the event payload's repository |
| R23 | HOB-23 | Boat `ref-*` runner-setup failures counted as timely pickups, so one failure made a pool healthy (found by the PoolHealth model) |
| R24 | HOB-23 | an unreadable jobs page left a pool assignable on no evidence |
| R25 | HOB-23 | selection by start wait alone sent a 60-minute job to the pool that starts it first |
| R26 | HOB-23 | a faster pool in a dearer price class won over free capacity |
| R27 | #3487 | a merge-group batch chose a pool too small to absorb it while GitHub-hosted was idle |
| R29 | #3488 | a saturated PR batch chose a slot already claimed by a waiting job |
| R30 | #3488 | an unreadable runner page and no pickup were treated as proven fleet capacity |
| R31 | #3500 | a merge-group batch chose a pool too small to absorb it while GitHub-hosted was busy (run 47452986766: 16 jobs on one idle `hobo` runner) |
| R32 | #3492 | paid pool capacity selected without a scoped funding claim for that runner |
| R33 | #3492 | an undeclared pool entered the routing decision |

## Work conservation and the job matcher

Where a pool's job matcher lived outside the engine, it could silently match nothing. The matcher is now part of the model and the engine.

- Model: `PoolRouting.tla` has an eligible queued job (`qd`), a per-pool controller cycle `Cycle(p)` that launches for the job the pool's matcher (`Matches`) returns, and an idle-cycle counter. `WorkConservation` says a healthy pool with a free slot beside a job it is eligible for never idles more than `StarveTicks = 2` cycles. The mutation `matcher-always-empty` reproduces the local-runner bug and TLC produces a counterexample.
- Engine: `jobEligible` (label sets, single-label rule, name exclusions, minimum age) and `pickJob` (merge groups first, then oldest) are pure. `starvedWithCapacity` is true when a pool has free slots, eligible jobs exist and it has made no launch for two ticks.
- CLI: `node --experimental-strip-types scripts/ci/pick-job.mts pick|count --matcher local|boat|agent37-trunk|agent37-hobo [--min-age S]` reads queued jobs as JSON lines from stdin; `starved --free N --eligible N --ticks N` prints `STARVED_WITH_CAPACITY` and exits 3.

### Controllers

The three controllers are box-side scripts: `/workspace/hob21/local-runner.sh`, `/workspace/shared/hobo/bin/boat-overflow.sh` and `/workspace/shared/hobo/bin/agent37-runner-controller.sh`. They call a copy of the engine at `/workspace/shared/hobo/lib/pool-routing/` (override with `POOL_ROUTING_DIR`); refresh it from `scripts/ci/` after any engine change.

| Controller | What calls the engine | Starvation signal |
| --- | --- | --- |
| local-runner | picks the job and counts eligible jobs through the CLI; jq only projects fields | no launch for 2 ticks with a free slot and eligible jobs: logs `STARVED_WITH_CAPACITY`, exits 3; matcher errors twice: exits 4 |
| agent37 controller | stale demand per class comes from the CLI (`agent37-trunk`, `agent37-hobo`) | an idle armed runner, stale eligible demand and no box wake or create for 2 loops: exits 3 |
| boat-overflow | not rewritten: its trunk, general and unservable tallies stay in jq. The engine audits it instead: it counts eligible jobs from the same job reads, and when the engine finds eligible jobs while the tally counted none, with room under `MAX_BOAT`, for 2 ticks, the tick exits 3 | as left |

Boat's demand tally is therefore tested for agreement with the engine, not replaced by it.

### Proven, bounded-checked, tested (job matching)

| Claim | Level | Bound or method |
| --- | --- | --- |
| a healthy pool with a free slot never idles more than 2 cycles beside an eligible job | TLC, bounded | `WorkConservation` in `PoolRouting.tla`, four pools, one slot, one queued job at a time, 101,250 states |
| the matcher-always-empty bug is caught | TLC counterexample, replayed on the engine | mutation `matcher-always-empty`; the engine launches in the counterexample state |
| `pickJob` returns a job exactly when the specification's eligibility predicate holds for some queued job, and picks merge groups first, then the oldest | tested | fast-check, seed 2303, 400 runs, random queues of up to 30 jobs against an independently written predicate |
| the TypeScript cycle matches the model's `Cycle`, `Enqueue`, `Observe`, `Change` and `Finish` | tested | fast-check action sequences of up to 60 steps; this is conformance of a transcription, not a refinement proof |
| a job name with quotes, pipes or regex characters cannot make the matcher match nothing | tested | R19, including a bash and CLI run over 148 jobs |
| the starvation signal fires at capacity, eligible work and two idle ticks | tested | R20 and a property over all three inputs |
| the shell controllers call the CLI correctly and exit on starvation | not tested automatically | the scripts live outside the repository; `bash -n` only, plus one dry run of boat-overflow that gathered jobs and was cut off by a timeout |
| the Z3 proof covers the matcher | no | the proof covers selection arithmetic only; the matcher is string and label logic |

## Pool health, metered pools and completion time

`classifyPoolHealth` (pure, in `pool-routing.mts`) turns evidence into a state: an unreadable jobs page or a stale or unreadable provider ledger (older than 3 hours) is down; two jobs refused at runner setup since the last sustained start, a job stuck past the limit, or a job abandoned since the last timely pickup is down; no outcome is unproven; at least 90% timely pickups is healthy; none is down; otherwise degraded. A job that failed at setup is never a pickup. `poolHealth` in `route-runner.mts` gathers that evidence from the queue. An unproven pool gets traffic only on evidence: an idle registered runner on a readable runners page, or for an on-demand metered pool a ledger pickup within 26 hours. An unreadable runners page still gives a pool whose health is otherwise admitted one slot (R18).

Blacksmith (`blacksmith-2vcpu-ubuntu-2404`) and Depot (`depot-ubuntu-24.04`) are prepaid pools beside Agent37 and Boat: capacity is `maxConcurrency` (4) less running jobs while the ledger shows included minutes, otherwise zero (`meteredSlots`, `prepaidVerdict`). `fleet-probe.yml` sends each a no-op job every six hours (and on dispatch) so a dead provider leaves a stuck job; the 5-minute cadence would spend included minutes.

`estimateCompletion` estimates start wait (pickup latency, a cold start when no runner is idle, and the queue ahead drained by the free slots) plus run time (history times a machine factor), fresh within one hour. Selection keeps the least estimate within the cheapest class. The engine is ready for estimates, but `route-runner.mts` does not yet feed per-job run-time history to it, so in production every pool currently has no estimate and selection falls back to sharing by free slots.

### Proven, bounded-checked, tested (health, metered pools, completion)

| Claim | Level | Bound or method |
| --- | --- | --- |
| no assignment without fresh pickup evidence; stale or unreadable data gives zero capacity; an unhealthy pool contributes exactly zero; a healthy pool has a fresh pickup; slots match the classifier; work conservation | TLC, bounded | `PoolHealth.tla`, one pool, `MaxConcurrency = 2`, 378,896 states, about a minute (`MaxConcurrency = 4`: 619,536 states, checked once, not in CI) |
| no flapping to healthy without new evidence; worse evidence never improves the state | TLC action properties, bounded | same run (`NoFlapToHealthy`, `BadEvidenceNeverImproves`) |
| a down pool recovers once fresh evidence arrives | TLC liveness, bounded, on demand | `liveness/PoolHealthLiveness.cfg` with `models/PoolHealth.tla`, `MaxConcurrency = 1`, 258,576 states, about 19 minutes; not in PR CI |
| zero ledger minutes means no job; no spend past included minutes; stale ledger is down; within `maxConcurrency`; shares proportional and order-independent; hosted only with no capacity | TLC, bounded | `MeteredPools.tla`, Blacksmith, Depot and one prepaid peer, `MaxConcurrency = 4`, 3,600 states |
| chosen estimate is no greater than any other eligible same-class healthy pool's; class never crossed; unhealthy excluded; fresh before stale; ties share by free slots in any order; no starvation | TLC, bounded | `CompletionRouting.tla`, two free pools and one prepaid, 331,776 states, about 40 s (every state is initial, so TLC checks the invariants on one thread; `ChoicesIn` computes the best set, weights and prefix sums once per state instead of once per ticket, which took the check from about 230 s to 40 s) |
| each of the 15 mutants above is caught | TLC counterexample | `tests/model-mutations.mts` |
| `classifyPoolHealth`, `meteredSlots`, `estimateCompletion` and the engine's class and estimate filters behave as the models say | tested | R21 to R26 and the generated properties; conformance of a transcription, not a refinement proof |
| the health classifier, metered capacity and the estimate formula | Z3, unbounded | ten obligations in `proof/pool_routing_induction.py`, each with a mutation Z3 must refute; transcribed by hand, not a refinement of the TypeScript |
| the 10 min + 30 s beats 30 s + 60 min example | tested | R25 (630 s against 3,630 s) |

## Known gaps

- `main-gate-workspace-shards.test.ts` and `routing-replay.test.ts` broke on 4b6fabb07 and were repaired by #3466's test hunks; they are ordinary tests, not properties.
- The model's `batch` mode is the same engine call as `auto`; that `divertSaturatedPrBatch` really calls the engine is tested (R17), not model-checked. The merge-group adapter's batch-fit rule and the PR diversion's waiting-job claim and pickup-evidence rules are tested (R27, R29–R31 and `equal-capacity-routing.test.ts`), not modeled.
- The adapter's observations (`poolHealth`, `takingJobs`, runner-page parsing) are tested, not proven.
- Completion estimates have no production data source yet (see above).
- TLC bounds: four pools, one slot each. The model has one queued job at a time and treats every pool as eligible for it; per-pool label differences are covered by the generated tests, not the model.
- The shell controllers are not covered by repository CI.
- The draw's uniformity is a statistical test, not a proof.

## Keep in sync

Inspect changes to the covered files since the review baseline, including uncommitted changes. Update the model, proof and properties for intentional behaviour changes, regenerate the counterexample fixture, add a regression property (with a reverting edit in `tests/regressions.mts`) for every routing bug fixed, rerun the check, and advance the baseline only after confirming correspondence. Use `/maintain-formal-verification-skill`.
