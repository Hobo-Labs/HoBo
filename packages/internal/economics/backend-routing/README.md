# `@hobo/economics-backend-routing`

`selectBudgetTarget` selects a healthy offer from the Yards supplied by the Station and returns that same offer, including its target object and endpoint. It subtracts the remaining credits from the monthly estimate and compares the net cost with the cap, all in integer micros. Equal cost and credits follow the Station’s declared order. An offer listed twice is considered once; two different offers for one target object throw a `TypeError` whose `cause` is the `DuplicateKeyConflict`. Pass an incumbent target object to retain it until the minimum savings threshold is met. The selector runs synchronously. Catch `BudgetRouterError` and inspect its `reason`. `no-healthy-offers` means every endpoint is unavailable or the Station has no offers, and `budget-exhausted` means every healthy offer exceeds the cap.

`BudgetUnique.smt2` checks the shared collector by induction over offers. The first occurrence fixes each target’s rank, repeats keep it, and a conflicting offer identifies the original and the conflicting values. The rank and insertion sequence remain inverse at every prefix, so the budget scan sees every distinct target exactly once.

`BudgetFirstPosition.smt2` tracks the original input position of one target, including when earlier offers repeat. The admission check rejects mutations that replace the first position, ignore a conflict or reject a repeated handle. It also checks the emitted collector against changes to its lookup, comparison and storage.

Fallback uses the same target object identity as incumbent selection. It returns the highest-ranked healthy, affordable offer with a different target, or `undefined` when there is none. Distinct handles can still share an endpoint or a failure domain. `BudgetFallback.smt2` checks the first distinct rank, including repeated offers and retention of the incumbent.

Cost-based choosing for a one-active fleet: whether to keep the active member,
hold, switch to another or fail over, and which eligible member to prefer, by
what each member costs. Nothing here knows an engine.

Which member *is* active is not decided here. The assignment register (the
majority-decided log of who is active), the cache-key replica, member health
and the one-active loop moved to `@hobo/fleet-core`
: `@hobo/fleet-core/assignment` holds
the register under the names it always had (`proposeAssignment`,
`readCurrentAssignment`, `ephemeralAssignmentReplica`, …, with
`AssignmentEntry` for `FleetAssignment`), and `@hobo/fleet-core/observation` holds
`eligibleForActive`, the one place a member's health is judged. A host runs
`createOneActiveFleet` and passes `decideFleet` or `routeFleetByBudget` as its
`chooseAction`; `@hobo/data-postgres` does the first, the hosted CI relay's
cache fleet the second.

## What this package owns

| Concern | Entry point |
|---|---|
| Billing periods and usage units | `billingPeriod`, `FLEET_USAGE_UNITS` |
| Keep, switch or fail over a database fleet | `decideFleet`, `parseFleetFinancialModel`, `parseFleetPolicy` |
| Route a loss-tolerant fleet by budget | `routeFleetByBudget`, `parseFleetOffer`, `parseFleetRoutingMarks` |
| A durable, majority-chosen command log over assignment replicas | `createImmutableJournal`, `createImmutableJournalRollover` |
| A journal voter whose documents, assignments and seal share one conditional object | `createAtomicObjectJournalReplica` |
| The operating plan and budget check for a declared continuity policy | `continuityFleetPlan`, `continuityBudgetCheck`, `continuityShortfalls` |

Both functions take the fleet's observations as `NamedObservation`s
(`{ name, observation }`, `@hobo/fleet-core`) and the current `AssignmentEntry`;
their names, outputs and ranking are what they were before the move. Each asks
`eligibleForActive` whether a member is healthy enough (mode `failover` when
the active member is failing, `switch` otherwise) and keeps the reasons it
gives: `unreachable`, `quota-exhausted`, `auth`, `unknown`, `never-copied`,
`lag 21m exceeds rpo 20m`, and `not-ready`, which `decideFleet` reports as its
`schema-not-current`. The health thresholds `rpoMs`, `failoverAfterMs` and
`FleetRoutingMarks.failoverAfterMs` stay input fields; a host fills them from
the fleet's `FleetPolicy` (`recovery_point_ms`, `failover_after_ms`). The money
thresholds stay here.

## Journals

The immutable journal is a command log whose entries are assignment-register
entries (`@hobo/fleet-core/assignment`): each epoch's reason links the digest of the
previous entry, so a majority of voters chooses one history. Its voters are
`AssignmentReplica`s that can also seal: the Postgres voter
(`@hobo/data-postgres`), the fenced Cloudflare D1 voter
(`@hobo/cloud-cloudflare`), the Upstash Blob voter built on
`createAtomicObjectJournalReplica` (`@hobo/data-upstash`), and the in-memory
voters of the tests. The journal asks the register for an early answer
(`earlyCurrent`, once a holder's history proves the current entry) and stops
offering an entry once a majority holds it (`stopAfterMajority`); both are
optional register fields, so every other one-active fleet behaves as before.
`createImmutableJournalRollover` moves a journal to a new generation of voters
with a checkpoint both generations agree on.

## Budget routing

`routeFleetByBudget` is for a fleet whose state may be lost, so a move needs no
copy and has no lag to judge: free, then prepaid, then the cheapest
pay-as-you-go member; the active member is left when it is projected to reach
`switchAt` (default 90%) of an allowance it would stop at, or would exceed its
budget cap; any other member is a candidate only below `switchBackBelow`
(default 80%), so a member left for its allowance is not chosen again within
the month. A move for preference alone needs a cheaper tier or month and
waits out `minDwellMs`. No cap means no money. A member failing longer than
`failoverAfterMs` is left for the best reachable one that is not past a stop
or a cap. Unknown is never a reason to move. Stored bytes are a level held
now; every other unit is projected to the end of the month at its rate so far.

`decideFleet` is the database fleet's policy: a planned switch only to a
standby that is provably affordable with headroom, a failover to the freshest
standby within the recovery point, preferring an affordable one over a fresher
one that is not.

### Network admission proof

The admission check requires the gateway source, schema and emitted exports together. It follows the generated parser into the shared core runtime and checks all six move definitions and their validator references.

Build this package and run `node model/check-admission.mts` with Z3
available. The checker reads the emitted network and budget selectors.
It verifies fleet admission against a matching incumbent, eligible target,
decision time, writer epoch, lag bound and optimal baseline destination.
It also checks health conjunction, net cost, budget, tie order and the
incumbent savings threshold. Each translated expression has a failing
control. The budget selector grammar checks the emitted rejection of
conflicting offers. `BudgetUnique.smt2` proves the scan sees each distinct
target once. The model assumes a valid fleet decision, trusted candidate
evidence and a matching network snapshot. It does not certify that an
external provider fenced a writer.

## Gates

- **TypeScript:** `pnpm --filter @hobo/economics-backend-routing run build`.
- **Protobuf + CUE:** `data-models/backend_routing.proto` (package
  `hobo.backend_routing`: usage, financial models, offers, marks, decisions
  and routes) with `backend_routing.cue` constraining every message;
  `src/_generated/` is generated by `pnpm run codegen`. Parse, don't
  validate: the TypeScript records are parsed derived types, and
  `parseFleetFinancialModel`, `parseFleetOffer` and `parseFleetRoutingMarks`
  are the only ways in.
- **PACT:** [`contracts/one-active-choose-action.pact.json`](./contracts/README.md),
  the `chooseAction` boundary of the one-active loop, replayed by
  `test/choose-action-pact.test.ts`. The cache replica's pact moved with the
  register to `packages/internal/fleet/core/contracts/`.
- **Tests:** `test/routing.test.ts`; `decideFleet`'s cases run in
  `packages/internal/data/postgres/test/fleet-policy.test.ts`. Both keep every test
  title and `expect` statement they had before observations became
  `NamedObservation`s (`pnpm run fleet:moved-tests -- O17`).

## Architecture placement

A policy library with an optional external specification (`@hobo/iac-alchemy/domain/backend-routing`):

- **Command/event & materialized view/projection:** `BackendRouting` models
  one-active fleet routing transitions through `FleetAssignment` commands and
  events (`InitializeFleetAssignment`, `ProposeBudgetSwitch`,
  `CompleteSealedSwitch`, `AbortSealedSwitch`, `PromoteFailoverStandby`) and
  projects state into `FleetAssignmentView`, using discriminated tagged unions
  for `TypedFleetAllowance` (`HardStop`, `Metered`, `UnknownOverage`),
  `FleetRouteDecision` (`Keep`, `Hold`, `Switch`, `Failover`), and
  `FleetAssignmentState` (`Unassigned`, `Active`, `SwitchSealed`), plus branded
  `RoutingHysteresisMarks` (`0 < switchBackBelow < switchAt <= 1`).
- **Actor, event store, snapshot, and read store:** The package keeps no
  embedded actor, event store, snapshot, or read store of its own; hosts either
  call `decideFleet` / `routeFleetByBudget` synchronously with the assignment
  register in `@hobo/fleet-core` or host `BackendRouting` on a `Domain.Platform`
  Layer (`Domain.InMemory`, `@hobo/data-eventstore-sqlite`, or distributed cluster).

## Network-constrained decisions

Import `selectNetworkTarget` from `@hobo/economics-backend-routing/network`
for a service with one demand. Each path ID identifies its terminal resource
and maps to a real BudgetServiceOffer. Its monthly estimate less remaining
credits replaces the resource fixed price. Use a common monthly horizon.
The returned selected offer is the baseline. Contingencies are conditional
on their named event. Neither partial search nor stale measurements return
a selected offer. Recheck live health before sending requests.

A writer failover requires a nonnegative safe integer loss window equal to the observed lag of an eligible candidate for that target. The selected path must cover that window. A planned switch can still omit the window. The proof checks the candidate scan, including a reported zero and absent or inconsistent evidence. Candidate measurements and provider fencing remain external inputs.

Pass a proposed `decideFleet` or `routeFleetByBudget` move to
`admitFleetTransition` with the observed network. It only admits an eligible
target matching the optimal baseline, incumbent and observation second.
Database moves also need the expected previous epoch, a fenced successor
and replication lag covering the reported loss window. This check cannot
issue a lease or perform a promotion. Keep the fleet assignment CAS.

Network admission rejects fractional, unsafe or negative decision
timestamps and reported loss windows. The time comparison uses integer
milliseconds, including the last millisecond of a valid second.
Admission.smt2 checks absent targets, paths, lag and epochs.
FleetScan.smt2 checks eligible candidates and the unique path index
during a scan. BudgetOrder.smt2 checks credit tie breaking, the signed
difference range and the savings threshold against an arbitrary
qualifying competitor. A retained incumbent stays within budget and
its extra cost is strictly below the switching threshold.

OfferProjection joins the emitted adapter guards and net price with the routing allocation projection. An arbitrary path prefix preserves provider cost and combined health at every priced key. For an optimal decision each served event returns the exact offer handle for its selected path. Unserved events have no offer, later rows preserve the baseline choice and nonoptimal decisions expose no target. Eight witnesses and thirteen mutations cover price keys, the first event, missing service and later events. Assumes immutable validated inputs and standard Map and array operations.

FleetWitness tracks the earliest matching index through the compiled candidate scan. At every nonempty prefix, admission implies that the same row supplies the requested backend, eligibility and, for fenced failover, the reported lag. An empty scan blocks admission. Four witnesses include zero lag, duplicate matches and two incompatible rows whose evidence cannot be combined. Eight mutations break the cursor, field bindings or admission link.

FleetProjection encodes an absent witness by the prefix length. The base and step preserve this encoding. The selected row projects into the emitted candidate predicate, which succeeds exactly when the prefix has a witness. Five mutations challenge the projected fields and first-match invariant.

Both sort callbacks returned positive for a row compared with itself. This violates comparator consistency even for a single valid backend. The compiled comparator checks now bind both ranking expressions, including the final name comparison. Z3 checks exact subtraction signs for finite binary64 inputs and proves the ordering and first eligible choice over arbitrary resolved keys. Equal rows preserve their input order under the standard stable sort contract.

Both fleet policies use calculator forecasts for usage, headroom and total monthly charges. A storage level is measured once. A rate scales by the elapsed and remaining periods. The writer budget receives whole units, while loss-tolerant routing retains partial units until the invoice rounds up. A known cost greater than every valid cap is unaffordable. The host callback receives only complete, safe integer quantities and charges. A forecast outside its numeric range gives unknown feasibility and an explicit reason. Exhaustion times stay exact throughout ranking, with unlimited duration ahead of every finite duration. The optional exhaustsInMs field is omitted when the time is unknown, unlimited or larger than a safe integer. Exact headroom admits a standby at 28 ms when the horizon is 25 ms and the factor is 1.12. Compiled projection guards partition missing facts, hard stops and metered units. The first exhaustion time and last maximum share survive every allowance prefix.

The compiled writer and loss-tolerant policies are checked against separate action tables. A planned switch needs a healthy, feasible choice and enough dwell. Emergency failover waits for the failure threshold and uses the first eligible standby in the policy order. The loss-tolerant fallback cannot cross a known hard limit or budget cap. Missing observations, equal thresholds and overflows are explicit cases.

Billing periods use the calculator UTC calendar for every nonnegative safe integer millisecond, including instants after the JavaScript Date limit. The start is inclusive and the end is exclusive. The admission proof checks that the backend forwards the original instant and preserves the frozen unit list.

Each parsed fleet offer validates and copies the nested financial model before ranking. Later changes to the input cannot change a parsed price. FleetInputs.smt2 checks unique allowance units, explicit prices exactly for metered allowances, headroom and hysteresis against the compiled guards. Nine mutations must produce counterexamples.

An on-failure plan keeps a healthy writer even when the dwell interval has elapsed. Scheduled backups need confirmed placement. Snapshot schedules must meet the recovery point and the copy interval. A local monthly ceiling still applies when the host approves a route. Continuity.smt2 checks admission, single-failure quorum and budget decisions against the compiled code. CopyCadence.smt2 checks binary64 halving on every safe nonnegative millisecond value.

Offer admission checks primitive strings before applying the backend, plan and source grammars. Observation dates must pass the calculator calendar. The allowance prefix proof starts from an empty set, rejects a repeated unit and preserves an earlier rejection. A valid list contains at most eight units.

MeterLookup.smt2 proves both compiled meter searches select the first matching reading. It covers absent and empty lists, repeated units, a zero first reading, and the largest array index. Ten mutations check the selection, presence and level rules.

A known zero allowance with positive projected demand blocks placement. The candidate omits the nonfinite projected fraction while retaining the stop reason. Zero demand on a zero allowance remains a known zero. The prefix proofs track the last equal peak and the first equal exhaustion time.

Emergency routing searches for an eligible standby first, then for a reachable fallback within the hard limits. FleetOrder.smt2 proves both searches return their earliest match in stable score order. Since every eligible standby also passes the fallback guard, the searches agree whenever an eligible standby exists.

MoneyAdmission.smt2 checks the compiled micro amount guard for every binary64 value. It compares the JavaScript safe integer and sign checks with the independent exponent and fraction constraints of a nonnegative 53-bit integer. Both zero encodings pass. Subnormal values, fractions, infinities, NaN and the first unsafe integer fail. The guard runs on the budget, switching threshold, monthly prices and remaining credits before scoring.

BudgetScan.smt2 characterizes the first entry of the stable score order for every offer prefix, both globally and restricted to the incumbent target. It binds the compiled health, affordability and identity filters and separates a lack of healthy offers from a budget shortfall. The argument assumes dense input arrays with stable offer fields and ECMAScript stable sorting.

The network package owns the CUE and Protobuf boundary and manual Z3 proof.
The network Pact checks offer identity and the two zone-loss contingencies.

## Evidence and approval for stateless routing

A `MoveSnapshot` describes the Station’s cost estimates in one currency,
exclusive credit and quote expiry instants, observed health, capabilities,
workload snapshot and owner policy. Use integer micros and epoch milliseconds
within the JavaScript safe integer range. A verified offer identifies the
actual endpoint by its SHA-256 digest. Do not put endpoint URLs, credentials
or raw provider responses into the approval journal.

An `ApprovedMove` binds one routing revision and previous target to the
selected target, timestamp, undo action and signed authorization. Protobuf
defines these records. CUE narrows values and checks sample ledger records
under `data-models/fixtures/approved_move`, including a malformed digest.
The valid fixture checks record structure only. Authorization requires
separate verification of the signature and current decision.

### Using a stable URL

Call `openApprovedGateway(path, options)` with the Station's public URL,
initial target, endpoint digest and activation time. All instances must
share the same protected local SQLite file, immutable initial route,
trusted owner public key, clock and allowlisted endpoint registry. The
registry must only resolve authorized targets. Protect both the initial
configuration and journal from deletion or rollback. Use HTTPS endpoints
without user info, queries or fragments. Plain HTTP is limited to loopback.
The Station keeps its public URL and forwards each request to `resolve()`.
Calls fail closed on an endpoint digest mismatch.

Supply current, locally available, authoritative health, quote and policy
observations via `observe`. Include only credits usable against that quote.
A stale, unverified or stateful incumbent cannot switch. Use the migration
coordinator for stateful workloads. A hold applies to every change, including
recovery. `review()` shows rejected choices, capability losses and monthly
estimates after credit expiry checks. Equal costs retain a compliant
incumbent. No estimate is recorded as realized savings.

After human review, sign `moveAuthorization(review.transition, expiresAtMs)`
with the owner's Ed25519 key outside the gateway. Pass the lowercase hex
signature, same expiry and decision digest to `apply`. The gateway reacquires
evidence and the latest revision in one immediate SQLite transaction.
A successful change appends one signed event. `history()` revalidates the
recorded authorization. To restore the previous verified target, repeat
the authorization flow with `review("undo")` and `apply(approval, "undo")`.
No automatic assignment writes, migrations, DNS changes or provider calls
occur. Call `close()` when shutting down.

`test/approved-move.test.ts` covers the consumer contract with two SQLite
connections and one loopback HTTP gateway across a switch and undo.
It checks 512 combinations of health, price and safety conditions.
A prior approval fails for every changed case.
`node model/check-approved-move.mts` checks credit expiry, caps, hold,
minimum savings and authorization with Z3 and eight unsafe mutations.
The model assumes authentic observations, signature verification and
serialized writes. It does not prove external health checks or network
availability.
The translator reads `compareInstants(instant(a), instant(b)) <op> 0` as
`a <op> b`, because `compareInstants` orders finite milliseconds
numerically. The selection grammar matches the deduplicated offer scan and
the fallback that skips the selected target.

A switch or undo at revision 4294967295 now fails during review before it can request a signature for an event outside the journal schema. Decisions without a transition still work. After building, run node model/check-approved-move.mts to verify the emitted capacity guard, last legal revision and three rejected mutations. All 74 package tests passed with the workspace SQLite setup.

The approval check translates the emitted freshness, hold, credit and exclusion predicates to integer arithmetic. It checks equality at credit expiry and at the budget ceiling, rejects future and stale observations and proves the exact range of signed time and price differences. Each translated addition and subtraction must stay within the JavaScript safe integer range. Nine guard mutations must expose counterexamples. A cancellation control retains the final integer result but overflows an intermediate sum.

The selection check follows the compiled gateway into the budget selector. It bounds each intermediate addition and subtraction and checks net cost and remaining credit ordering, threshold equality, refusal precedence and recovery identity. A normal switch must beat a compliant incumbent by at least one micro. Undo can cost more when the previous endpoint still qualifies.

The approval checker verifies the emitted transaction and clock recheck against the authorization predicate. It covers equal timestamps, an advancing clock and a rolled-back write. History decoding checks the gateway, workload, revision, deadline and signature. Clock values, provider observations, digest collision resistance, signature verification and atomic durable storage are external assumptions.

Approval verification checks the actual signature payload against the generated event fields. The journal proof uses arbitrary prior entries to check append, unchanged history on refusal, replay protection and restoration of the preceding target. The change time and constant undo action are journal metadata outside the signature. History integrity therefore requires protected storage.

The journal proof tracks target IDs and endpoint digests together. An undo restores both from the preceding entry. The authorization check lifts the emitted revision and binds the decision digest to both the proposal and the transition. Replay uses the same signature verifier on the decoded payload. This relies on the Protobuf library preserving the checked scalar fields through binary and JSON conversion, deterministic JSON and Ed25519 verification, and SQLite returning the inserted key and bytes unchanged. The SMT proof does not verify those libraries.

The compiled budget comparator orders by net cost and then by remaining credit. For the ID-sorted input, stable ties preserve ascending ID. The order proof checks transitivity and a prefix minimum against an arbitrary qualifying competitor, including a compliant incumbent. It assumes standard stable array sorting.

## Ordering

An approved move is confirmed only when the clock reading, compared as an instant, is not before the proposal and is before the expiry.

## Model imports

The backend-routing proofs import the calculator and routing model helpers
through their `@hobo/economics-calculator/model/<name>` and
`@hobo/economics-routing/model/<name>` exports, never by relative path, so the
declared dependencies carry the edge for turbo and impact selection.

The package `typecheck` covers the checks under `model/`.

## Model entries

Workspace proofs can import the network admission check through
`./model/check-admission`. Node runs the `.mts` source with type stripping.
The model sources are excluded from the published package.

## SMT verification

The `model/approval-capacity.mts` proof uses [measured SMT dispatch](../../../../tools/model-check/README.md#standalone-smt-lib). Run `bash tools/model-check/install-native.sh` from the repository root to enable pinned native solvers on Linux x64. Keep Z3 installed for new or changed obligations and for machines without those binaries.

Proof models in other packages import `@hobo/economics-backend-routing/model/billing-month` by package name.
