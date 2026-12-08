from z3 import And, Ints, Not, Solver, sat, unsat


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
