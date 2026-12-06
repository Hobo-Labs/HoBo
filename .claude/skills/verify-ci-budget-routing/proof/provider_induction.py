"""Verify provider spending and held funds are included in exposure."""
import os
import sys
from z3 import And, Not, Real, Solver, get_version_string, sat, unsat

if get_version_string() != "4.15.4":
    raise SystemExit(f"expected Z3 4.15.4, got {get_version_string()}")

observed, held, cost, cap = [Real(name) for name in ("observed", "held", "cost", "cap")]
exposure = observed + held
if os.environ.get("CI_PROVIDER_PROOF_MUTATION") == "ignore-observed":
    exposure = held
if os.environ.get("CI_PROVIDER_PROOF_MUTATION") == "ignore-held":
    exposure = observed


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
    print(f"PASS {name}: all exact real values satisfying the assumptions")
    return True


valid = [observed >= 0, held >= 0]
checks = [
    prove("observed spending is included", valid, exposure >= observed),
    prove("held funds are included", valid, exposure >= held),
    prove("admission covers observed spending and held funds",
          [*valid, cost >= 0, cap >= 0, exposure + cost <= cap],
          And(observed + cost <= cap, held + cost <= cap)),
]
print("SCOPE: exact-real exposure with nonnegative truthful observations; not TypeScript refinement or external billing")
sys.exit(0 if all(checks) else 1)
