"""Prove the pool-routing ticket arithmetic for any number of pools.

Pools are indexed 1..n in label order. Each has a standing: proven
(healthy, or unproven with an idle registered runner), probational (degraded
or unproven, admitted by its traffic sample) or excluded (down, or not
admitted). The tier in use is proven when any proven pool has a free slot,
else probational. w(k) is the tickets pool k holds: its free slots when it is
in the tier in use and has one, else 0. P(k) is the prefix
sum, P(0) = 0 and P(k) = P(k - 1) + w(k). The engine gives ticket t to the
least k with t < P(k). Each obligation is checked for all integers (and all
reals for the draw), so the results hold for every n, not a bounded one.
"""

import os
import sys

from z3 import (And, Bool, Implies, Int, Ints, Not, Or, Real, Solver, ToInt,
                If, sat, unsat, get_version_string)

if get_version_string() != "4.15.4":
    raise SystemExit(f"expected Z3 4.15.4, got {get_version_string()}")

MUTATION = os.environ.get("POOL_PROOF_MUTATION", "none")


def prove(name, assumptions, conclusion):
    witness = Solver()
    witness.add(*assumptions)
    if witness.check() != sat:
        raise RuntimeError(f"{name}: assumptions are unsatisfiable or unknown")
    solver = Solver()
    solver.add(*assumptions, Not(conclusion))
    result = solver.check()
    if result != unsat:
        print(f"FAIL {name}: {result}")
        if result == sat:
            print(solver.model())
        return False
    print(f"PASS {name}")
    return True


healthy = Bool("healthy")
free, k, j, t, n, total = Ints("free k j t n total")
p_prev, p_k, p_j, p_n, w_k = Ints("p_prev p_k p_j p_n w_k")


def standing(h, idle, share, sample):
    """0 excluded, 1 probational, 2 proven."""
    admitted = And(share > 0, sample >= 0, sample < share)
    proven = Or(h == 3, And(h == 1, idle > 0))
    if MUTATION == "admit-down":
        proven = Or(proven, h == 0)
    if MUTATION == "unproven-zero":
        proven = h == 3
    return If(h == 0, If(proven, 2, 0), If(proven, 2, If(admitted, 1, 0)))


def weight(is_healthy, slots):
    return If(And(is_healthy, slots > 0), slots, 0)


def holds(ticket, prefix):
    return ticket <= prefix if MUTATION == "off-by-one" else ticket < prefix


checks = []

checks.append(prove("weight is a healthy pool's free slots or nothing", [],
                    And(weight(healthy, free) >= 0,
                        weight(healthy, free) <= If(free > 0, free, 0),
                        Implies(weight(healthy, free) > 0,
                                And(healthy, free >= 1)))))

checks.append(prove("prefix monotone: base", [p_j == p_k], p_j <= p_k))
checks.append(prove("prefix monotone: step",
                    [p_j <= p_k, w_k >= 0], p_j <= p_k + w_k))
checks.append(prove("prefix nonnegative: step",
                    [p_prev >= 0, w_k >= 0], p_prev + w_k >= 0))

owner_interval = And(p_prev <= t, t < p_k)
least = And(holds(t, p_k), Not(holds(t, p_prev)))
checks.append(prove("least holder lies in its interval",
                    [p_k == p_prev + w_k, w_k >= 0, least], owner_interval))
checks.append(prove("no earlier pool holds a ticket in pool k's interval",
                    [p_j <= p_prev, owner_interval], Not(holds(t, p_j))))

checks.append(prove("owner is healthy with a free slot",
                    [p_k == p_prev + weight(healthy, free), p_prev >= 0,
                     least],
                    And(healthy, free >= 1)))

h, idle = Ints("h idle")
share, sample = Real("share"), Real("sample")
st = standing(h, idle, share, sample)
checks.append(prove("a down pool is excluded", [h == 0], st == 0))
checks.append(prove("a quiet pool with an idle runner is proven",
                    [h == 1, idle >= 1], st == 2))
checks.append(prove("a sampled-in degraded pool is probational, a sampled-out one excluded",
                    [h == 2, share > 0, share <= 1, sample >= 0, sample < 1],
                    st == If(sample < share, 1, 0)))
proven_slots, prob_free = Ints("proven_slots prob_free")
tier_proven = proven_slots > 0
prob_weight = If(tier_proven, 0, If(prob_free > 0, prob_free, 0))
if MUTATION == "probational-equal":
    prob_weight = If(prob_free > 0, prob_free, 0)
checks.append(prove("no ticket reaches a probational pool while a proven pool has a slot",
                    [proven_slots >= 1, prob_free >= 0], prob_weight == 0))

checks.append(prove("pool k holds exactly its weight in tickets",
                    [p_k == p_prev + w_k, w_k >= 0],
                    And(p_k - p_prev == w_k,
                        Implies(w_k > 0, And(p_prev <= p_prev, p_prev < p_k)))))

checks.append(prove("no capacity anywhere when the total is zero",
                    [p_k == p_prev + w_k, p_prev >= 0, p_k <= p_n, w_k >= 0,
                     p_n == 0],
                    w_k == 0))
checks.append(prove("a pool with weight makes the total positive",
                    [p_k == p_prev + w_k, p_prev >= 0, p_k <= p_n, w_k > 0],
                    p_n > 0))

u = Real("u")
raw = ToInt(u * total)
ticket = If(raw < total - 1, raw, total - 1)
checks.append(prove("a draw buys a ticket inside the total",
                    [u >= 0, u < 1, total >= 1],
                    And(ticket >= 0, ticket < total)))

running, cap, slots = Ints("running cap slots")
inv = And(free >= 0, running >= 0, free + running <= cap)
pick_free = free if MUTATION == "no-decrement" else free - 1
checks.append(prove("capacity: pick", [inv, free >= 1],
                    And(pick_free >= 0, running + 1 >= 0,
                        pick_free + running + 1 <= cap)))
checks.append(prove("capacity: finish", [inv, running >= 1],
                    And(free + 1 >= 0, running - 1 >= 0,
                        free + 1 + running - 1 <= cap)))
checks.append(prove("capacity: observed change",
                    [inv, slots >= 0, slots <= cap - running],
                    And(slots >= 0, slots + running <= cap)))

h1, h2 = Bool("h1"), Bool("h2")
f1, f2 = Ints("f1 f2")
merged_h = And(h1, h2) if MUTATION != "merge-best" else Or(h1, h2)
merged_f = If(f1 < f2, f1, f2) if MUTATION != "merge-best" else If(f1 > f2, f1, f2)
checks.append(prove("a merged label is no healthier and no larger than either observation",
                    [], And(Implies(merged_h, And(h1, h2)),
                            merged_f <= f1, merged_f <= f2)))

print("SCOPE: integer and real arithmetic; IEEE-754 rounding of u * total is "
      "covered by the engine's clamp and the conformance tests, not here")
sys.exit(0 if all(checks) else 1)
