# @hobo-labs/engine

Evaluate policy, compare hosting offers and price workloads.

```ts
import { evaluateAgentGuardrail } from "@hobo-labs/engine";
```

[Package exports](https://github.com/Hobo-Labs/HoBo/blob/main/packages/engine/package.json) define the public entry points. The [release build](https://github.com/Hobo-Labs/HoBo/blob/main/scripts/release/bundle-distribution.mts) bundles their private dependencies.

## Browser estimates

Import the calculator directly from the browser entry point to keep server-side
policy, catalog hashing and provider dependencies out of a static site.

```ts
import { compareProviders, parseComparisonRequest } from "@hobo-labs/engine/calculator";

const snapshot = parseComparisonRequest(JSON.parse(workloadAndOffers));
const rows = compareProviders(snapshot);
```

Each row identifies the offer and its status. For an estimated row, display
`cash`, `currency`, `withinBudget`, itemized `lines`, `purchases` and `remaining`
balances. Refresh the snapshot when rates, usage or eligibility change.
[Calculator examples and scope](../internal/economics/calculator/README.md)
cover usage bands, credit bundles, conditional adjustments and verification.

Use the workspace pnpm version to update the engine lockfile. The CLI checks the installed lockfile byte for byte before loading SDK dependencies.

## Routing observations

Import `routingActor` from `@hobo-labs/engine/matching/routing`. Create one
mailbox per fleet and budget currency. Feed a full, consistent observation
after a change to price, usage, connectivity, health, capacity or policy.
The engine snapshots each message before queuing it. A partial feed must
be joined by the caller before submission. Revisions increase across
restarts. Time is in Unix seconds, with exclusive quote expiration.

```ts
const actor = routingActor("checkout", "USD", {
  journal,
  now: () => Math.floor(Date.now() / 1000),
  apply: submitCutover,
})
const result = await actor.receive({ revision, network, pricing, expires })
```

Obtain journal from routingJournal inside the Alchemy RoutingSignals layer.
Keep it in scope for the whole mailbox lifetime. The Alchemy aggregate owns
serialization across processes. A hold consumes the revision. Invalid
snapshots fail before admission. Journal rejection prevents dispatch.

Provide one calculator offer per resource, with the same timestamp, currency,
workload and accounting horizon. Optional pricing budget must equal the
network ceiling in currency units. Each offer estimates the fixed reservation
charge once. Network unit charges remain marginal. Do not duplicate shared
credits across independent offers. The optimizer considers the supplied
paths and joint distribution. Only a complete optimum may be dispatched.
A writer additionally requires an eligible fenced fleet transition.

Apply the baseline only. Revalidate expiry and use fleet ID and revision as
an idempotency key at the target. Enforce assignment compare-and-swap and
fencing at the provider. Echo the revision and evidence with applied or
refused only after a definite result. Submitted leaves the action pending
for asynchronous cutovers. A thrown exception or mismatched receipt leaves
it pending too. After checking provider state, submit a settle message
with the original evidence and success flag to the same journal.
Never infer failure solely from timeout.

The executable routing Pact exercises the in-process port over the existing
calculator and routing CUE and Protobuf payloads. No transport is added.
Build the package, then run `node model/check-routing.mts` for the finite
trace check over optimizer results, clock changes, journal refusals and
provider outcomes. This check covers representative observations and does
not certify external provider behavior.
`node model/invoice-dispatch.mts` proves invoices through dispatch; it reads the
routing quote keys from `@hobo/economics-routing`'s model through `repoPath` from
`@hobo/repo-root`, so it runs from a checkout.
The invoice proof splits each precision grid into independent batches of up
to six observation scales. It waits for every batch in a grid before
reporting success. Each worker checks the complete ordered solver output,
including the satisfiable witnesses. The default limit is four workers or
the available CPU count, whichever is smaller. Set `HOBO_PROOF_WORKERS=1`
to run the batches serially alongside other proofs. The price mutations
run separately with an extra simplification step after equation solving.

The engine proofs import the calculator, routing and backend-routing model
helpers through their `@hobo/economics-*/model/<name>` exports and the built
modules through the package roots, never by relative path, so the declared
dependencies carry the edge for turbo and impact selection.

### Auditing a signal

After building the engine and its workspace dependencies, run
`node model/check-observation.mts observation.json USD 100` with the
expected currency and the observation processing time in Unix seconds.
The file is a RoutingObservation, as in contracts/pacts/routing.pact.json.
With no arguments, the audit exercises that Pact and variations including
a fenced writer, a mismatched epoch, an expired quote and a truncated search.

The manual checker executes the built mailbox with an accepting journal
and a recording provider. It verifies the pricing and decision certificates,
then compares the actual provider arguments, receipt and action order to
the authorized decision. This does not contact a provider. It assumes a
trusted fleet policy produced the candidate list. Review actual provider
enforcement and delivery separately from this per-observation certificate.

FleetPaths.smt2 checks every final hop before fleet approval. A mismatched path rejects even when it is outside the optimal route. The actor leaves the journal unchanged and never dispatches on this error. Expiry, a missing writer fence and a multiple-demand veto take precedence. The observation audit checks these ordering rules against the compiled actor.

ActorCompletion.smt2 distinguishes fourteen possible outcomes after solving, including the precedence of holds and invalid paths, acknowledgement loss, unmatched receipts, expiry between reservation and application and asynchronous submission. Each outcome has a witness. The solver checks clock reads and journal attempts against the emitted mailbox guards and the single-exchange journal relation.

ActorInterrupt.smt2 extends the compiled mailbox and journal step to interrupted calls. It distinguishes a failed first clock sample or fleet read before the initial write from a failed second sample or action copy after acknowledgement. The latter leave the reservation pending without contacting a provider. The proof uses one invocation without intervening writes.

### Signal safety proof

The routing trace command also requires Z3. It reads the emitted actor,
checks the mailbox sequencing and extracts its clock, admission and receipt
guards. Mailbox.smt2 checks both time samples and every outcome, including
a failed reserve, a failed settlement and an unconfirmed provider result.
Each invocation starts only after its predecessor resolves or rejects.

Journal.smt2 proves the initial and inductive cases of the RoutingSignals
safety invariants with no revision or trace bound. An arbitrary revision
can be newly issued only by a fresh reservation. Its only settlement is
from pending. The outstanding set is exactly the pending revision or empty.
The proof instantiates the previous invariant at the probe, incoming and
current revisions. Stuttering preserves the invariant unchanged.

This uses the journal contract for atomic admission and matching evidence,
standard Promise sequencing and plain data snapshots at receipt delivery.
Provider enforcement, eventual response and clock accuracy remain assumptions.

### Solver and actor composition

Dispatch.smt2 combines the routing solver's prefix hypotheses and emitted
outcome definition with the actor's translated guards in one Z3 query.
It derives the minimum at dispatch for an arbitrary rival, including a
check of the selected rank's feasibility. A shorter visit prefix, a stale
input or an empty feasible set cannot reserve. The deadline induction
uses an arbitrary resource and proves that later observations in the
same snapshot cannot extend its expiry. A confirmed application requires
matching revision and evidence. The proof admits both a fenced writer
dispatch and an unresolved submission.

This uses the frontier coverage and winner invariants from the routing
proof. Feasibility and objective values refer to the compiled network.
The caller still supplies the observations and provider evidence.

### Invoice to dispatch

The routing verification command composes the calculator's translated
cash and adjustment operations with the routing compiler's fixed,
marginal, scenario and budget operations and the actor's dispatch guards.
InvoiceDispatch.smt2 chooses an arbitrary resource and scenario in the
winning assignment. Other fixed and variable charges are arbitrary
nonnegative totals. The budget check is one factor of the compiler's
validity product. The proof checks that the resulting bill equals the
independent decimal bill and stays within the ceiling on dispatch.

For each accepted scale there must be witnesses for an exact-budget
dispatch with a negative line adjustment, an active discount and a
dispatch that leaves an expensive resource unused. The proof uses the
invoice prefix invariant, the quote key and conversion laws, and the
solver's frontier hypotheses. It concerns the action sent to the
provider. Actual provider billing and execution are outside the model.

ResourceExpiry.smt2 instantiates the actor's emitted minimum cutoff and
the routing compiler's stale predicate. For each prefix it proves both
that every resource bounds the expiry and that the chosen expiry comes
from the original deadline or a specific resource. A stale result retains
a witness. These invariants imply the exact freshness premises consumed
by Dispatch.smt2 and the safe millisecond range at station dispatch.

Observation.smt2 checks the emitted revision, expiry, currency, time
and count guards. It instantiates decimal alignment at every scale allowed
by the pricing schema, including fractional micros. An accepted explicit
budget and the network ceiling agree on every integer bill. When the
pricing request omits the budget, the network still enforces its ceiling.

JournalCardinality.smt2 computes the difference in issued and settled
counts through an arbitrary revision prefix. A fresh reservation adds
exactly one issuance even when revision numbers skip. The only new
settlement closes the pending revision. Neither set loses a member and
the count difference always equals the pending bit.

FleetDispatch.smt2 combines the emitted backend admission predicate, actor guards and route optimality proof. A dispatched writer requires a matching target, incumbent, observation second and successor epoch with lag covering the reported loss window. A maximum epoch cannot advance. The proof assumes truthful candidate evidence and external enforcement of fencing.

A dispatched writer failover must have an eligible candidate whose observed lag matches the explicit loss window. The actor checks cover absent and understated loss, evidence split across candidates, a genuine zero, and planned switches. The provider still enforces fencing.

Receipt classification is checked before commitment. Only matching revision and evidence with a submitted outcome can return pending. After dispatch, settlement requires a matching final receipt.

The actor reads the receipt outcome once before settlement. Mailbox.smt2 checks that an arbitrary later provider mutation cannot change the returned outcome or contradict the journal success bit. The old implementation admitted a counterexample where settlement recorded success and the caller saw refusal. The compiled actor checks exercise both mutation directions.

Appending any number of signals preserves readiness and release for existing entries. Among new arrivals only the first can immediately start, and only if the previous tail has already released.

Queue.smt2 binds the predecessor, completion promise and both recovery handlers from the compiled actor. For arbitrary prefixes only the next queued invocation can begin, after the previous invocation settles and its continuation runs. A rejection releases the queue just like fulfillment. This safety property requires standard Promise semantics. It does not guarantee a provider response or scheduler fairness.

Reserve the JSON representation of the payload sent to the provider, including the full quoted network and any fleet authorization. Previously a maxAge change could preserve the evidence. ActionEvidence.smt2 checks the emitted payload projection against an arbitrary receipt and rejects eight field mutations. The compiled actor also rejects a receipt reused across freshness policies. Evidence follows JSON data semantics with omitted optional values and trusted plain fleet data. Treat stored evidence as sensitive operational data because it includes topology and fleet decisions.

The actor checks each JSON field before reserving. Nonfinite projections, transformed values, sparse arrays and exotic objects cannot silently change the evidence. Undefined optional object fields still mean absence. EvidenceData binds the emitted callback to field and child validity, assuming standard structured clone and JSON traversal on finite data. NaN and both infinities reproduced the lost projection and now fail before journal or provider effects. The routing and observation verifiers passed.

The backend FleetWitness proof and its FleetProjection export provide the first matching row to FleetDispatch. The engine checks that the imported projection preserves the candidate predicate. At an empty prefix or with no eligible match, the prefix length is the sentinel and dispatch is blocked.

InvoiceDispatch now uses the routing batch predicate before the actor can issue an action. It derives the nonnegative coefficient, admissible scale and wire range for each resource, then checks the actual converted micros against the adjusted invoice and plan budget. A comparison exception or failure anywhere in the batch prevents issue. Strict model typechecking, observation and actor checks passed including mutations that skip comparison, prefix or suffix rejection.

The observation verifier now checks the first pricing or envelope rejection against the compiled actor. All twelve rejected observations produced no clock reads, journal writes or provider calls. Controls cover overlapping schema failures, quote scope, duplicate identifiers, precision, overflow and deferred validation. A valid observation still applied. Strict typechecking, observation checks and 1,728 abstract actor traces passed.

JournalDispatch combines compiled mailbox guards with JournalPort for one actor exchange. A lost reservation acknowledgement leaves a pending record and prevents dispatch. A lost settlement acknowledgement can leave a durable success without an applied response. The model covers undelivered calls, expiry, refusal, uncertain receipts and the final safe stream position. It assumes atomic storage, truthful acknowledgements and no independent settlement during the exchange. Ten mutations, actor traces and observation checks passed.

JournalRaces extends a reservation through any finite sequence of competing journal writes. The first matching settlement consumes the revision. Subsequent actor receipts cannot replace its outcome or overwrite a newer revision. An applied response requires the actor to win settlement and receive its acknowledgement. The model permits conflicting verdicts to test exclusion. Provider truth and fencing are external. Nine mutations, five reachability checks, strict typechecking and actor verification passed.

The actor audit now checks semantic network failures after pricing and before reading the clock, writing the journal or contacting a provider. InvoiceDispatch composes the first network error with quote and mailbox admission. Six mutations bypassing admission or changing error precedence produced counterexamples. Strict model type checking, 1,728 actor traces and the observation audit with twelve additional rejection cases passed.

InvoiceDispatch now carries schema admission and compiled observation guards through quotation, routing and provider dispatch. For all 259 budget and price scale pairs, Z3 excludes disagreement between the declared budget and the routed bill and finds a positive invoice exactly at the ceiling. Removing the clock, invoice, ceiling or admission link yields a counterexample. Both actor suites and strict model type checking passed.

EvidenceTree uses the compiled evidence guards to check the induction step for arbitrary object keys and array positions. Missing optional properties stay absent, null stays present and other fields survive each extension. Nine changes to omission, addressing, counts, child validity or value preservation produced counterexamples. The actor suite passed. The proof uses native JSON scalar round trips and structured clone on finite data trees with ordinary properties.

For each already queued signal the number of outstanding starts, finishes and releases drops by one on every productive step and stays fixed on later arrivals. Under fair scheduling and eventual resolution or rejection of each awaited operation, later arrivals cannot starve it. This counts steps, not elapsed time or provider settlement.

JournalOnce counts reservations and provider calls for an arbitrary revision in a single atomic journal. Every dispatch requires its own acknowledged reservation. Revision monotonicity prevents a second call even after a lost acknowledgement, competing settlement or newer observation. Seven mutations produced counterexamples. A single call can still have an uncertain provider outcome.

JournalDelay.smt2 separates the acknowledgement of an optimal reservation from the resumed provider call. The saved evidence and expiry follow the suspended invocation across intervening writes. There is at most one dispatch per revision. A checked race allows a settled revision to resume after another is admitted. Providers must atomically reject superseded revisions at application time.

JournalSnapshot.smt2 tracks the chosen objective and an arbitrary alternative from reservation until the provider call resumes. A suspended action retains its original eligibility, approval, evidence and sample age bounds even when another observation changes the journal. The optimum is relative to the reserved observation. External providers still need to fence superseded revisions.

JournalEncoding.smt2 carries a field at an arbitrary position through the emitted evidence checks and journal transition. A failed encoder or invalid field prevents reservation and delivery. A reservation with a lost acknowledgement remains pending. The proof treats native JSON completion as an external outcome and checks both outcomes, including a valid value that cannot fit the runtime string representation.

EncodingCapacity.smt2 proves the exact issue and dispatch conditions for encoded evidence. Holds can consume the last safe journal position. A reservation leaves room for settlement and cannot issue against a pending row or a stale revision.

DispatchCoverage.smt2 links the emitted duplicate offer guard to the number of reachable keys. Each unseen offer can add at most one key, so a repeated key leaves too few remaining positions for full coverage. A dispatched resource must obtain its own quote at every supported budget scale.

DispatchBinding composes the price map update with the calculator invoice and the emitted reservation charge across all seven accepted price scales. Writing a new key establishes exact micros for that resource and preserves every preceding amount. An arbitrary prefix of reservations therefore totals the corresponding invoices for used resources. DispatchCoverage checks that a duplicate in any prefix leaves a permanent shortfall in distinct keys. This uses the host sort preserving the input rows.

EventDispatch binds a calculator invoice to the selected event at each quote precision. It derives budget compliance, weighted cash and optimality against every feasible rival from the compiled event folds and actor gates without assuming a validity bit for the invoice. A cheaper rival can remain undiscovered in a partial search, which cannot issue.

ActorHandoff combines both promise reactions with completion, interruption and journal advancement. At every finished queue position the successor can proceed after fulfillment or rejection. An unresolved reservation retains its evidence and blocks later observations until settlement. A new observation cannot rewind a committed revision or timestamp. The proof covers this actor in isolation, with external writes covered separately by JournalRaces.

SharedQuote projects the winner and any competing plan over the same price table with independent reservation choices. Extending both cost prefixes preserves the exact expected currency amounts and budget checks. A resource used by both cancels from the fixed cost difference. Cost minimization excludes cheaper feasible rivals. A latency minimum may cost more.

ClockReplay connects the audit to the compiled freshness cutoff and both reads of the fixed audit clock. For optimal routes, extending a resource prefix preserves equivalence between the minimum expiry and the independent per-resource age check. The audit now holds fractional timestamps. Five witnesses and eight mutations exercise time bounds and stale prefixes.

OfferDispatch substitutes the calculator comparison and funding predicates into the emitted quote and dispatch checks. For any offer, an unpriced line, unsupported refund, short or incomplete funding, or a comparison failure prevents the clock read, journal writes and provider issue. Nine witnesses and eight mutations cover the joins and each effect.

The actor proof now checks that every effect requires a retained receipt, a valid bundle result and normal termination in both wallet searches. Witnesses include both cutoffs despite a retained receipt, a bundle rejection and dispatch with exactly exhausted work. Three additional mutations exercise the calculator boundary.

Every clock read, journal write or provider dispatch now requires agreement on a funded receipt in the optimized and replay maps. The proof distinguishes retained receipts from fresh writes and checks the effect of malformed stages and cash grants. Five additional witnesses and four mutations exercise these cases.

HandoffRaces checks the successor of an issued reservation across arbitrary competing writes. Only the winning actor can acknowledge application. Awaiting can coexist with a newer journal revision. Lost acknowledgements, interrupted calls and a competing settlement still release the next queued message, whose admission uses the durable row. The proof assumes valid journal inputs and atomic journal operations.

The invoice, observation and event obligations now use the same comparison return and charge predicates as dispatch. They link the bundle and reward clock to the quote time and the offer count to resource cardinality. Every issued event requires both funded receipt checks alongside budget compliance and the objective bound at each supported scale.

DispatchCoverage uses the actual distinct offer count and replayed comparison result. Each remaining offer can add at most one key, so a successful comparison must introduce a fresh key at every insertion. All resource lookups require funded replay and the compiled observation checks across every budget scale.

InvoiceDispatch derives funding from the selected wallet receipt and checks it against the independent purchase history before applying adjustments. Nonnegativity follows from replay. Every admitted scale includes a positive replacement at the exact budget with a negative line delta.

InvoiceDispatch instantiates the calculator readback result at each admitted price scale. It reconstructs the signed coefficient from consumed digits, verifies the recovered scale, and checks the exact cash charge against the event budget. Negative controls break the sign, digit, scale and amount links.

InvoiceSettlement composes the priced event with the actual mailbox handoff and journal race. Every call retains the funded amount, exact budget, selected optimum and reservation identity. An acknowledged success requires the local settlement to win. A competing settlement cannot create a local acknowledgement. Witnesses include a clone fault, a lost first acknowledgement and a lost last acknowledgement.

ObservationSettlement joins the compiled admission, wallet, event ranking and issued journal race obligations across all 259 pairs of quote and budget precision. A call retains the observed revision, quote timestamp and exact amount within the original budget. An acknowledgement carries that revision, timestamp and token through settlement. Each pair admits a funded exact-budget acknowledgement at the largest safe revision. Seven mutations break those links. The proof uses the journal transition contract and successful integral time and revision parsing. It makes no claim about provider delivery.

ReservationEntry joins the priced intake with the actor before the issued-reservation assumption. Every second clock read, provider call, settlement attempt and successful reply requires an accepted reservation with the observed revision, timestamp and evidence. A held record can change storage without starting a race. Rejected observations and clock or fleet faults preserve prior state and release the mailbox. This uses the journal port contract and treats parser outcomes as inputs to admission.

ReservationBill checks the submitted reservation before a write, acknowledgement or provider call is assumed. The request requires replayable wallet funding, the exact selected event bill within the observed budget and an optimum against every feasible rival. Stored reservations preserve the revision, evidence and observation time. Each of the 259 budget and quote precision pairs has a funded exact-budget witness with a lost acknowledgement at the maximum safe revision. Ten controls sever admission, journal, invoice or observation links. The result uses the journal port contract and the compiled intake and event ranking predicates.

ParserIntake replaces both independent parser outcomes in the priced actor proof. The network and comparison parsers wrap the generated ones in the calculator array-shape guard, so the engine reruns the calculator and routing parser proofs, which bind each package root to `withJsonArrays` over its generated parser, checks that the backend-routing network parser is the routing one, reruns schema and parser verification and instantiates both exit functions behind `arrayExit`. Array-shape, JSON and schema failures for either argument reject before clock reads, journal changes or provider calls. Reaching those effects requires both exits, observation checks, a successful quote batch and no routing error. Nine witnesses exercise each failure class and a call. Nine mutations bypass guards or trigger effects too early. This uses ordinary finite input data, standard module and clone semantics and the journal port contract.

BudgetScale links both imported decimal functions and the emitted comparator to the observation predicates. For each permitted fractional length, removing one trailing zero preserves the full order against a network cap in millionths and shortens the scale. Canonical coefficients use the emitted alignment and zero collapses directly. The result follows for every admitted amount by induction. Witnesses cover exact equality, strict order and trailing zeros, with six mutation controls. Assumes standard bigint conversion and exponentiation.

PriceGuarantee exports the implication proved inside ObservationSettlement for every quote and wire precision pair. A call carries the observed revision and time, the exact funded bill with a replayable receipt, the normalized ceiling and an objective no worse than any feasible rival. Station proofs instantiate the same typed formula with shared actor variables. Mutation controls change the quote time, receipt amount and objective tie rule. The implication uses the engine model of a validated manifest and its external clock and journal contracts.

DelayPayload composes the emitted ActionEvidence projection with the journal delay and optimum snapshot. Capturing a reservation binds all fields to its evidence. A suspended invocation preserves that payload and its admissible objective across storage interference, including a newer reservation. A matching pending row still carries the original data. Five witnesses and eleven mutations check preservation and expiry. The evidence interpretation uses native JSON round trips on checked data. A call may resume after supersession, so provider-side revision enforcement remains necessary.

DelayOwnership tracks a matching settlement from initial capture until resumption. While the dispatch waits, the original row holds exactly until its first matching settlement. A newer revision requires that settlement in a strictly earlier step. Six witnesses include success, failure, the final safe stream position, supersession and both kinds of resumption. Eleven mutations challenge the history and emitted guards. Atomic journal operations and truthful external settlement are host contracts. The model admits superseded calls, which require provider revision fencing.

ResourceExpiry now carries the count of stale observations through every dispatch prefix. The emitted routing guard agrees with the existence of an invalid timestamp, including when a later fresh resource leaves an earlier failure in the receipt. The maximum resource count still fits a native array. Mutations drop the first failure, forget prior failures or permit one stale observation.

ActorBalance uses the compiled mailbox handoff and journal update rules. For each serialized exchange, the stream position equals the accumulated number of holds, reservations and settlements. Reservations exceed settlements by exactly one while pending and by zero otherwise. A failed acknowledgement can hide a durable write from the caller. Six witnesses and ten mutations cover interruption, loss and stream exhaustion. This induction assumes atomic journal operations and a single writer during the exchange. Interleaved writes are checked separately by the race model.

ActorRaceBalance uses the journal balance invariant with the compiled handoff and competing writer model. The original reservation increments the grant count. Each intervening write preserves the count, and at most one settlement changes it across the competing and local attempts. A successor can add one hold or reservation. Six witnesses and eleven mutations cover lost acknowledgements, exhaustion, later revisions and unresolved reservations. Journal operations are atomic and each actor attempts settlement of its own reservation.

DelayBalance links the compiled resume clock and journal transitions to a count for an arbitrary revision. Each issued reservation is in exactly one class at any prefix. Its acknowledgement was lost, it is waiting, its resumed clock check failed or it invoked the provider. The last two classes and lost acknowledgements are terminal for that revision. Six witnesses and eleven mutations cover supersession and simultaneous resume and settlement. This assumes atomic journal updates. A delayed call can outlive the reservation and still requires provider fencing.

DelayFaults combines ActorInterrupt with the delayed reservation and journal balance proofs. A released grant has one outcome before dispatch. The clock throws, the reading fails validation, the action copy fails or the provider is invoked. Each interruption consumes the waiting grant without adding a call. Arbitrary intervening journal writes preserve the accounting, including when another revision supersedes the grant. Six witnesses and ten mutations check the transitions. Provider enforcement of revision fences is still required.

DelayExpiry follows the failed settlement queued when a reservation expires before dispatch. It tracks one local attempt through intervening writes and delivery or acknowledgement loss. Only the matching pending reservation may close. The write preserves the observation timestamp and cannot overwrite a competing success or a newer revision. The joint induction checks saved evidence, clock and copy faults, stream position and reservation counts. Six witnesses and ten mutations exercise the boundaries under atomic journal writes.

DelayReceipt follows each tracked provider invocation across arbitrary intervening journal writes. A matching final response preserves its reported verdict until settlement. Submitted, mismatched or missing responses cannot enqueue a final close. Each call permits at most one local settlement and a superseding revision blocks local acknowledgement. Seven witnesses and twelve mutations check the joint induction. This assumes atomic journal operations and standard Promise delivery. Provider effects still require external fencing.

BudgetDispatch joins the routing budget threshold with the emitted mailbox decisions for the same network, prices and objective. A previously feasible rank in the visited prefix ensures a solution no worse on that objective. Reservation still requires exhaustion, freshness, encodable evidence and fleet authorization. Dispatch requires journal acceptance and the second clock check. Application requires a matching receipt and commitment. Seven witnesses and eight mutations cover these guards. This statement concerns completed guard evaluations. DelayFaults and DelayReceipt account for interruptions and competing journal writes.

EvidenceSlots follows every array index through the emitted evidence replacer. Traversal fails for holes and explicit undefined entries even if extra named keys mask the length mismatch. A completed pass combined with the key count guard implies every index is present and every named extra is absent. Five witnesses and eight mutations check this induction. The argument assumes standard JSON traversal of cloned data and unmodified built-in prototypes.

CurrencyScan derives the prefix premise of the observation proof from the compiled some callback. An arbitrary probe before the first mismatch has the expected currency. The first failing position stays fixed, no later offer is read, and a successful scan covers every position. The argument assumes ordinary dense arrays produced by the validated pricing parser.

The pre-step dispatch implication only covered prior resources in a prefix with room for one more sample. ResourceExpiry now checks the updated limit and stale gate for every position through the final sample. Maximum-length witnesses include the last sample setting the cutoff, the last sample failing freshness and an earlier sample governing the limit.

ObservationVerdict checks which failure is visible when revision, network, pricing, currency, budget, cardinality and quote checks compete. It binds the replay guards and emitted actor predicates at each admitted budget scale. Network and pricing parser outcomes and the downstream quote outcome are inputs to this composition.

QueuePayload binds the emitted clone, callback argument and returned promise to the queue induction. Each successful enqueue owns a fresh position. Its callback reads the snapshot taken at that position even after later submissions or caller mutation. A clone exception allocates no position. Fulfillment and rejection belong to the same returned promise. Positions follow successful enqueue order under standard structured clone and promise semantics.

QueueReplies combines the queued closure and promise invariant with the emitted completion and handoff rules. Settlement extends the completed prefix by one. Earlier results stay fixed and later promises remain open. A provider result reaches the caller only on the matching acknowledged path. Submitted requests return pending, and faults reject their own promise without blocking queue release.

Routing evidence preserves the sign of zero through JSON replay. Negative zero requires raw JSON support. Without it the actor rejects the observation before reserving an action. EvidenceTree distinguishes both zeros and checks each accepted field against the decoded record or array.

The delayed dispatch proof constructs the evidence record from the emitted payload keys and the fleet guard. Independent named reads reconstruct all seven fields. Equal records must identify the same payload, including optional fleet authorization. DelayPayload uses that reconstruction when a reservation survives interference.

Actor intake checks the identity of the parser functions exported by the calculator and routing packages, including the backend routing re-export. Both package proofs check the emitted entry points and their reachable modules before the actor composes their validator contracts.

Both parsed inputs must pass the recursive array check before the generated parser can admit them. ParserIntake connects those exits to the compiled actor. A malformed input preempts both clock reads, fleet inspection, all journal writes, dispatch and settlement. Separate witnesses isolate each array failure while JSON and schema validation would pass.

DelayOutcome combines the compiled clock, receipt and journal guards. For every tracked grant the actor either waits, has a call or settlement in flight, or has a single terminal outcome. Expiry and final receipts share one settlement attempt. Once a local outcome is recorded it cannot change under subsequent journal interference. A submitted reply ends the actor turn without claiming the provider completed the work.

DelayOrigin carries the suspended payload, snapshot and invocation time through the provider response, settlement and all later writes. A submitted reply can outlive its journal entry. A local final acknowledgement still needs the original pending revision. The theorem checks freshness at invocation and optimality against the original alternatives, without assuming the quote remains current when the provider responds.

FleetDispatch.smt2 proves both directions of each fleet handoff. Reservation requires an optimal live plan with encodable named paths and an authorized destination. Dispatch also requires acceptance and freshness. An applied result requires a committed, confirmed success. The obligations use the compiled admission and mailbox guards.

JournalEncoding.smt2 tracks the first invalid field over every finite traversal prefix. Once a field fails, later valid entries cannot restore the reservation or authorize dispatch. Issuance requires every visited field to pass, including the signed-zero check. This relies on the runtime visiting the specified JSON fields in order and reporting serialization failures.

WriterScan.smt2 uses the routing schema guarantee that a writer key is a nonempty string when present. The first writer in any demand prefix requires a single fenced, admitted destination before dispatch. The proof models an absent key with length -1 and uses the truth value of the compiled callback for each demand.

EvidenceForest.smt2 proves that a traversal of a sibling prefix, a field and its children agrees with a flat journal scan from any prior failure and offset. The empty forest preserves the cursor. Each extension reuses the emitted evidence guards and the first-failure update from JournalEncoding.smt2. EvidenceSlots supplies the fact that a valid child sequence has no holes. This covers finite JSON traversals and leaves runtime stack, allocation and serialization failures at the existing encoder boundary.

EvidenceForest.smt2 now imports the slot transition to derive that a valid array traversal has no holes. The empty array is the base case. At the last index the preceding traversal supplies the induction hypothesis. The proof derives the enumerable key count and excludes extra properties on an accepted array, including those that would mask a missing slot. The model covers ordinary data arrays with enumerable indices and no inherited indexed values.

ReservationBill.smt2 applies the shared price guarantee at the first attempted reservation. It checks quote freshness, exact funding, budget and optimality before the journal confirms a write. The same contract mutations must yield counterexamples even when neither handoff nor provider invocation occurs. The solver also exhibits a funded attempt without handoff.

At attempted reservation and provider invocation, the feasible flags and cost, peak latency and risk values in the price guarantee agree with the solver rows at the selected and competing ranks. The cost equals the weighted event bill plus the preceding variable payments and their fixed cost share. Scenario mass sums to 10000. Even a zero-weight event must fit the hard budget.

PathRetention checks that a pending action and its decoded ticket retain the same network and plan across competing journal writes. For every allocation whose index projects the selected identifier at reservation, invocation still projects that identifier using the original path order. The witness set includes a two-path reversal in a newer observation. This uses the ticket identity and projection results and assumes atomic journal updates and value-preserving structured clones.

PriceGuarantee carries the weighted cap through attempted reservations, dispatch and settlement. The score is in ten-thousandths of a micro-unit. A submitted budget therefore bounds the score after multiplication by the decimal unit factor and conversion by ten billion. A selected event with positive probability and a bill below the ceiling makes the weighted bound strict. Four mutations test scale and strictness at both handoff boundaries.

ActorBalance counts durable reservations over arbitrary completed mailbox turns in one journal without intervening writers. Each grant contributes once to a lost acknowledgement, failed second clock read, expired sample, failed copy or provider invocation. An invocation counts even if the provider never returns a successful reply. The five witnesses include the maximum number of calls. Six mutations omit or miscount outcomes.

DelayTotals tracks the number of grants still waiting across all revisions. An arbitrary resumption takes one waiting grant and enters one outcome. A simultaneous reservation adds one grant to either the waiting count or the lost acknowledgements. The proof carries the tracked waiting flag as a lower bound, allows newer writes during resumption and bounds invocations plus outstanding grants by the durable grant count. Five witnesses and seven mutations exercise the transition.

DelayTotals also subtracts any tracked revision from the global outcome counters. Each residual remains nonnegative. A resumption of that revision preserves all other calls and faults. Only a distinct new grant can grow the residual queue or lost acknowledgement count. Swapping clock, copy, expiry or lost acknowledgement counters survives the earlier conservation check and fails this refinement. Swapping invocation and expiry fails both checks.

QueueEffects counts the provider calls made by a serialized mailbox through each completed reply prefix. Each call yields an applied, refused or pending reply, or a rejected promise after dispatch. Holds and errors before dispatch add no calls. A lost settlement acknowledgement can hide either a durable application or a refusal. The proof distinguishes both states from a still-pending reservation. Other writers' calls are excluded from the mailbox count.

DelayEffects reuses the mailbox count relation for a tracked revision across arbitrary interfering writes. A call is in flight, awaiting settlement or attributed to its final reply. If the acknowledgement is lost, the actor's send history still distinguishes an expired reservation from a provider call, even after a newer revision replaces the journal entry.

## SMT verification

The `model/budget-scale.mts` proof uses [measured SMT dispatch](../../tools/model-check/README.md#standalone-smt-lib). Run `bash tools/model-check/install-native.sh` from the repository root to enable pinned native solvers on Linux x64. Keep Z3 installed for new or changed obligations and for machines without those binaries.

Proof models in other packages import `@hobo-labs/engine/model/mailbox` and `@hobo-labs/engine/model/price-port` by package name. These exports are for the workspace only: the published package does not include them. `pnpm --filter @hobo-labs/engine typecheck` covers the proof scripts in `model/` as well, so an API change that breaks one fails before anyone runs the proof.

The package `typecheck` covers every file under `test/`.
