from z3 import And, If, Ints, Not, Solver, sat, unsat


def check(name, conditions, expected):
    solver = Solver()
    solver.add(*conditions)
    result = solver.check()
    if result != expected:
        raise AssertionError(f"{name}: expected {expected}, got {result}")
    print(f"{name}: {result}")


shared_setup, kept, avoided, lookup, extra_wait = Ints(
    "shared_setup kept avoided lookup extra_wait"
)
same_work = And(shared_setup >= 0, kept >= 0, avoided >= 0, lookup >= 0)
before = shared_setup + kept + avoided
after = shared_setup + kept + lookup + extra_wait

check("With equal runner wait, elapsed time falls exactly when avoided work exceeds overhead",
      [same_work, extra_wait == 0, (after < before) != (avoided > lookup)], unsat)
check("With equal runner wait, zero avoided work and positive overhead is slower",
      [same_work, extra_wait == 0, avoided == 0, lookup > 0, Not(after > before)], unsat)
check("Added runner wait can erase the reduction in executed work",
      [same_work, avoided > lookup, extra_wait > 0, after >= before], sat)

build, shard_a, shard_b, shard_c, dispatch, contention = Ints(
    "build shard_a shard_b shard_c dispatch contention"
)
durations = And(build >= 0, shard_a >= 0, shard_b >= 0, shard_c >= 0,
                dispatch >= 0, contention >= 0)
ab = If(shard_a >= shard_b, shard_a, shard_b)
longest_shard = If(ab >= shard_c, ab, shard_c)
serial_shards = shard_a + shard_b + shard_c
sequential = build + serial_shards
parallel = build + longest_shard + dispatch + contention

check("Parallel shards reduce wall time exactly when overlap exceeds dispatch and contention",
      [durations, (parallel < sequential) !=
       (serial_shards - longest_shard > dispatch + contention)], unsat)
check("A tested-tree checkpoint cannot beat the time spent on required remaining work",
      [same_work, extra_wait >= 0, after < shared_setup + kept], unsat)
check("Contention can erase a positive parallel overlap",
      [durations, serial_shards > longest_shard, parallel >= sequential], sat)
