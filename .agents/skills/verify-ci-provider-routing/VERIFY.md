---
name: verify-ci-provider-routing
description: Verify direct hosted runner eligibility, ordering, workflow binding and account settings across sessions.
---

# Hosted CI provider routing

## Run

Use the repository toolchain, installed workspace dependencies and the pinned
Z3 4.15.4 from mise. Alternatively set `HOBO_Z3` to the matching native binary.
On Linux x86-64, run `bash tools/model-check/install-native.sh` once to
select tlc-rs for the measured models and Yices for this linear integer
proof. Both executables are checksum-verified. Other proof logics retain Z3.
The entry point builds its workspace dependencies through Turbo. When the
caller already built both packages for this tree, set
`HOBO_FORMAL_BUILT_PACKAGES="@hobo/ci-gh-actions @hobo/data-vercel-blob"`
to measure verification alone. All eight checks run sequentially in one Node
process. The proof solver and model checkers still run in their own processes.

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-ci-provider-routing
```

A pass requires successful executable checks, no invariant violation in either
TLA+ model, and a counterexample for each deliberately weakened model or proof.
Every SMT obligation first checks that its assumptions are satisfiable and then
requires the negated conclusion to be unsatisfiable. Unknown results fail.

## Selection proof

For each provider, `proof/routing.mts` converts the **actual TypeScript selector's**
Boolean results into a decision tree, reducing identical branches. The solver proves
equivalence to an independent rule over those inputs. Each provider must also
have a satisfying grant. The rule requires an enabled integration, matching
policy ID, selected repository, matching owner constraint, requested provider,
permitted primary label, matching architecture and matching label pin. It also
requires the following conditions.

- An organization-only provider requires an organization unless the integration
  is Lizard and the personal App has been acknowledged.
- Public jobs require explicit opt-in and exclude BerryBox and Heaven.
  Jog needs recent evidence, prepaid credit and a matching machine. Public
  Jog runs require a writer for the same attempt and organization jobs require
  a runner group that permits public repositories.
  Restricted public Boat jobs require both the author and starter on the list.
- Private jobs do not require public permission. Public permission never
  overrides the other constraints.

The table has 11 independent bits per provider, one additional bit for Lizard,
three additional bits for Boat and six for Jog. The run evaluates 194,560 inputs across 24
providers including combinations the editor normally prevents. Each positive
result must also return the expected provider, exact label and platform.
The abstraction uses representative equal and unequal values, one default
primary label and an explicit pin. It does not quantify over all strings.

For arbitrary finite lists sorted by priority and then ID rank, the induction
step proves that the first eligible candidate is a minimum and is present
exactly when the list contains an eligible candidate. An empty prefix has no
winner. The first extension selects precisely when eligible. For each further
extension, a previous winner remains the winner and precedes the new candidate.
Otherwise the new candidate wins exactly when eligible. The proof checks the
previous minimum against an arbitrary previous eligible witness, the new
minimum against the appended candidate, and transitivity of the order. It
assumes a total ID ranking and a correctly sorted input. It does not verify
the JavaScript sorting implementation.

## Session proof

The accepted write model requires equal read and target accounts and equal
read, prepared and committed revisions. The solver proves the binding for arbitrary
integer account and revision identities, and proves that a second commit using
the old revision cannot succeed once the revision differs. This assumes an
atomic conditional write, no revision reuse and a correctly scoped store.
The TypeScript check drives two accounts through the real control handler,
SQLite and the hosted Blob adapter over the in-memory SDK.

`ProviderSessions` explores two accounts with at most two writes apiece,
an editor that can change accounts between read and save, an interfering
writer, and a fresh route decision. Its active bit represents eligibility with
all other routing inputs fixed. `PairApproval` explores two concurrent approvals,
logout, replay and reads with two ticks per deadline across clock values 0–4.
Only successful authentications can finish. The implementation check uses
the actual millisecond boundary, including authentication finishing at expiry.

| Evidence from the local run | Result |
|---|---:|
| ProviderSessions distinct states | 610 |
| PairApproval distinct states | 106 |
| Deliberate faults with expected counterexamples | 6 TLA+ and 5 SMT |
| Ordered pairs across priorities, pauses and Linux architectures | 13,248 |
| Dashboard label and platform choices | 222 |
| Platform and pin combinations over those choices | 7,992 |
| Workflow binding combinations | 12,288 |
| Reachable serialized settings states | 585 |
| Save, pause, unassign and disconnect transitions | 8,190 |

The settings search starts empty and runs to a fixed point over two Boat
integrations and one Depot integration. Every serialized state is reloaded,
every edit is applied to each state and private and public winners are checked.
The workflow check crosses three events with 12 independent failure flags for
identity verification, repository ID and name, ambiguous connection, missing
account, run ID, attempt, event, active status, SHA, repository and head
repository. Four cases can read settings. The three clean cases qualify and
a same-repository pull request can also have a merge SHA different from the
head SHA. The check supplies the identity verdict and GitHub responses.

Two previously failing traces are now regressions. An edit opened on account A
could be accepted after switching to B when both revisions were empty. The
HTTP revision now binds origin, account and store revision. A pairing approval
that began before expiry could complete at expiry. The code now checks the
clock after authentication.

## Covered code and limits

- `packages/internal/providers/ci/gh-actions/src/provider-routing.ts`
- `packages/internal/providers/ci/gh-actions/src/provider-settings.ts`
- `packages/internal/providers/ci/gh-actions/src/provider-access.ts`
- `packages/internal/providers/ci/gh-actions/src/provider-page.ts`
- `packages/internal/providers/ci/gh-actions/src/provider-pairing.ts`
- `packages/internal/providers/ci/gh-actions/src/hosted-control.ts`
- `packages/internal/providers/ci/runner-catalog/src/relayrunner.ts`
- `packages/internal/providers/ci/runner-catalog/src/hosted-runners.ts`
- `apps/relay/src/provider-settings.ts`

The checks assume authenticated principals, valid stored records created by
the settings handler, GitHub metadata faithful to the run, and store isolation.
They establish safety at the read and commit points. A later pause cannot
recall an already issued label. They do not prove live vendor availability,
pricing, account entitlements, GitHub scheduling, production Blob semantics,
browser behavior or eventual job completion.

The provider settings and direct route payloads use TypeScript and Zod.
The configuration fixtures use the existing CI Protobuf types. The settings and
workflow consumer Pacts check conditional saves, conflicts, successful routes
and refusals against hand-authored expectations. Existing CUE
project constraints and the hand-authored OIDC JWKS Pact do not verify these
new JSON endpoints. Run the adapter's `oidc.test.ts`, `provider-workflow.test.ts`
and the hosted relay's `provider-routing.test.ts` for complementary boundary
coverage. When changing a gate, add its independent condition and failure
dimension to the proof. When changing a session transition, update its model,
negative control and real-code trace together.

## Reproduce the solver comparison

After building the same packages, capture the SMT-LIB queries and verdicts
from the positive proof and all five mutations. The common input requests
models and uses standard incremental checks for the QF_LIA fragment.

```bash
dir=$(node --import ./scripts/lib/ts-loader.mts .agents/skills/verify-ci-provider-routing/bench/replay.mts)
cd "$dir"
time z3 z3.smt2 > original
time z3 common.smt2 > standard
time cvc5 --incremental common.smt2 > cvc
time "${XDG_CACHE_HOME:-$HOME/.cache}/hobo/verification/yices-smt2-2.8.0" --incremental common.smt2 > yices
for output in original standard cvc yices; do
  grep -Ex 'sat|unsat' "$output" | diff - expected || exit 1
  if grep -Ei 'error|unknown' "$output"; then exit 1; fi
done
```

Use Z3 4.15.4 and cvc5 1.5.0. Record medians over 15 separate invocations
of each solver, including process startup. The replay compares verdicts and
requests models. Many satisfying assignments are valid. Run the complete
suite separately to check the actual interactive solver protocol and ensure
every negative control fails for its expected reason.
