# @hobo/control-plane — the Yard control-plane kernel + Planner

Production package for **S2-01** (Yard kernel) and **S2-02** (Planner + Matching).

A coherent vertical: a **Deploy command** becomes past-tense **events**, the pure
**Planner** resolves them to a content-addressed `DeploymentPlan` DAG, and a
**materialized view** (projection) reconstructs deployment state from the log.

## Stable identifier ordering

Catalog and profile matches break ties by UTF-16 code unit order. The same
ordering applies to plan resources, desired state, pending operations and
projection rows. For example, `p-0` precedes `p_1` regardless of host locale
or registration order. This can change a previously tied provider selection.
Hosting budget evidence retains its existing commitment format.

## Persistent local volumes

Use `openVolumeStore(absolutePath, authorizedTenant)` from `@hobo/control-plane/recovery` for an operator-owned SQLite blob partition on a private disk. Install the filesystem provider at the composition root. Use the authenticated tenant and a trusted local path. Keep the partition outside the replaceable workload directory. SQLite serializes owner changes and data access on a single machine. Do not place it on network storage.

Call `allocate` with a stable ID, origin, region, exclusive or read-only access, backup policy ID and monthly cost in millionths of a dollar (null if unknown). Repeating the same request recovers an interrupted allocation. `mount` requires the latest retained revision and persistent compute in the same region. Pass the resulting revision and workload to `read` and `write`. Every pause, resume or detach changes the revision and fences older leases. Replace by detaching then mounting on the new workload. Teardown retains bytes and charges. Inspect `inventory()` for ongoing cost and required backup policies. This local adapter tracks adopted partitions without claiming authority over the external source.

To delete a created partition, detach first, display `previewRemoval(id)` to an authorized owner, then pass the separately confirmed digest to `remove(id, confirmation)`. Compare the returned tenant inventory with the retained resources. The ID is retired permanently. This verifies logical removal, with physical erasure and existing backup retention governed separately. Close the store after use. The application-level SQLite restriction is independent of OS disk isolation.

The package typecheck and `test/volume.test.ts` exercise the SQLite port and competing connections. The private tables enforce uniqueness, foreign keys and lifecycle checks without introducing a provider wire format.

Commercial provider pricing catalogs use `pricingCatalogHashFromCommercialRefs` in
`src/commercial-pricing.ts` (sorted product-ref digest) without altering resource
definition `catalogHashOf`.

Each `match.Decided` records the winning definition, ordered ranking, and the inputs
to its audit trail. `catalogContentHash` and `rejectedCandidates` identify the catalog
snapshot and give each excluded definition's ID and reason.

An SDK `b.bucket()` is collected as data with an object-storage paradigm. The
planner lowers it to the durable `objectStore` capability, so provider-owned
bucket implementations can satisfy it without an app selecting a provider.
SDK key-value, queue and topic declarations likewise keep their distinct
capabilities without inventing consistency or message-delivery guarantees.

A generic `data` resource gets its capability port from its paradigm. A port or
paradigm without a mapping keeps its bare name, so `hobo:data` becomes `data`.
Matching then needs a provider that advertises that name, or it rejects the plan
with a remediation.

SDK `b.secret().allow(...)` declarations lower to `secretRef` and preserve
their requested `access` and `put` operations as required capabilities. A
read-only provider cannot satisfy a write request. The SDK/CLI planner tests
cover collection and selection; provider authorization and realization still
require the provider's own conformance and contract evidence.

Before apply or destroy, the resource actor records a fresh operation generation
and the exact program and desired-spec hashes in the deployment stream. It
passes that generation through the generic IaC program to the executor and
only reuses it on crash recovery when the trusted host verifies that the exact
generation cannot overlap or duplicate a prior effect. A changed
in-flight operation, or one without that guarantee, enters reconciliation. So
does a resumed apply that fails, whether or not the failure is retryable: the
failure proves nothing about the interrupted attempt, which may have created the
resource. A failure recorded for an apply that was not interrupted can still be
retried or rolled back. A
trusted route issuer must bind the generation to its tenant,
deployment, resource and action, and fence prior uncertain effects before
authorizing a successor.
Destroy records its own generation, distinct from the preceding apply, so a
replayed apply authorization cannot identify the destroy operation.

A resource is converged when it is provisioned and its recorded spec hash equals
the desired one. A changed resource is updated in place, and its earlier outputs
stay readable until the new apply succeeds. A destroyed resource that the plan
still declares is created again. A provisioned resource whose fact has no spec hash
is blocked as `specification-unverified` and the run returns `needs-human`, even when
its history holds a plan. `reconcileResource` checks for a blocked provider
move again under the actor lease, because another run can record an apply after
the orchestrator read its snapshot.

A fatal apply failure crosses the no-go threshold and stops the run. When
`noGoThresholdResources` is passed, only a failure of a listed resource crosses it,
whatever its classification. An uncertain outcome never does. The run then rolls
back, unless a resource of the plan was provisioned, updating, destroying or failed
at the last completed deployment or rollback. In that case it returns `needs-human`.
A resource from an earlier run that never completed does not count, so it is
destroyed too.

Deployment transitions use the same stream CAS as resource starts. An active
transition prevents new applies and permits destroys only for its recorded
resource IDs. Unresolved work blocks convergence, and rollback cannot overtake
a pending apply.

An operator teardown calls `runCompensation` with `recoveryEvidence`, which may
be empty. The transition opens only when the call supplies evidence for every
live stateful resource. Every port except compute, endpoint, HTTP service,
network, route, schedule and service counts as stateful, so an unknown port
needs evidence. Each entry holds one statement for one resource:
`backup:<reference>`, `rollback:<reference>` or `waiver:<reason>`. A reference
cannot contain whitespace, `@`, `?` or `#`, which keeps signed URLs and embedded
credentials out of the log. Each statement is stored as a
`deployment.RecoveryEvidenceRecorded` event with the actor who gave it, in the
same append as the transition start. Recorded evidence never admits a later
teardown. A transition that is already open, including an automatic rollback,
was admitted when it opened, so resuming it needs no evidence. A caller that
delegates the destroy uses `recordRecoveryEvidence`, which applies the same rule
and writes to `recovery-evidence:<deploymentId>`. Without evidence the result is
`needs-human` with
`missingRecoveryEvidence`. If a live resource is no longer in the plan, the
result is `needs-human` with a `resource-outside-plan` pending operation.
Neither case writes an event or calls a provider. The automatic rollback of a
failed first apply omits `recoveryEvidence` and is not gated. The gate records
what the operator states; it does not check that a backup restores.

The resume verifier is a trusted host boundary: a point-in-time status check
alone is insufficient unless credentials or the provider enforce that fence
through the resumed operation.

An IaC provider can mark an error `requiresReconciliation` when a financial
claim or provider operation may have taken effect. The executor records the
operation and any reservation ID. The resource actor persists
`ReconciliationRequired`; the orchestrator returns `needs-human` without
retrying or compensating, including after replay. The deployment view exposes
the affected resources and reservations, and drift remains unknown until the
outcome is reconciled.
That guard also follows resources removed from a later deployment plan.
Nonterminal resource and deployment events cannot clear an unresolved outcome
from the actor, deployment view, or topology view during replay.
An unclassified error after the executor invokes apply or destroy is also
uncertain. A retryable pre-effect denial must carry both
`requiresReconciliation: false` and `executionOutcome: "not-started"`;
the host must only inject providers that can substantiate that assertion.

`resolveResourceReconciliation` records an operator's verified outcome against
the exact uncertain event. The host authorizes the operator and supplies separate trusted verifiers for
provider outcome and financial disposition. One verified recovery fact records
the terminal apply, destroy, or no-effect outcome; unrelated delayed resource
facts cannot clear an uncertainty. A no-effect resolution requires the
reservation to be settled or released, or independently verified as absent.
It restores the last verified resource state and its outputs and spec; if no
prior state is recorded, the host must independently verify an absence claim.
Recovery itself never releases or settles funds. The event includes the
verification references, reservation, and a digest of the complete claim;
matching retries are idempotent and conflicting evidence is rejected.
`resource.Reconciled` is a host-owned fact: the event store must restrict its
writers to trusted control-plane code. An unauthenticated generic event writer
must not be allowed to append recovery facts directly.

## Budget-aware hosting placement

`plan(bindle, { deploymentId, objective: "maximize-credits", hostingBudget }, registry)`
consumes pinned `HostingPlanningInput` evidence from `data-models/hosting_planning.proto`.
It normalizes declared billing units against bounded usage and an explicit horizon,
then filters unaffordable offers before the existing deterministic matcher ranks them.
Expected cost ranks offers; conservative exposure, including fixed and transition
charges, consumes available allowance. One planning pass accounts for shared credits
and provider-account ceilings across every selected resource. Planning never reserves
money or calls a hosting provider.

For budgeted hosting, the planner compares whole configurations. At each
resource it considers the eligible definitions with the highest specificity
and then highest priority. It keeps the existing deterministic region and
binding choices. Each alternative starts from fresh accounting for the same
snapshot. The lowest total expected cost wins among complete eligible plans.
Equal totals retain the first path in local price and definition order.
The registry and capability checks must be deterministic across replays.

When an intent names a region, Matching drops every capable definition whose
declared regions exclude it and records the reason. If none is left it returns
`placement.region-unavailable` instead of writing an unoffered region into the
plan. A definition that declares no regions is not bound to one.

The search visits at most 128 paths, including rejected branches. If more
remain, the planner returns `budget.search-incomplete` without a commitment.
Narrow placement criteria to reduce the search space. This result says
nothing about whether an affordable deployment exists.

After building the package, run `node model/check-shared-allowance.mts`
with Z3 4.15.4 on PATH. It checks the two-resource shared allowance model,
80 bounded comparisons with the compiled planner and the search limit.

A `provider.cost` constraint requires a financial snapshot for its named payer.
The planner adds that account's settled spend, commitments, unresolved exposure
and recovery reserve to the bounded charges for all selected resources. The
payer's funded period must cover its complete quoted liability. The issued
commitment expires with the earliest applicable quote, credit or ledger window.
Returned quotes and commitments are snapshots that can be retained across placements.

Every fixed or transition charge names its actual billing account and cost class.
Source egress, destination overlap, cleanup and retention can therefore consume
separate account ceilings. Credits apply only to their account, financial period
and eligible classes; an empty class list covers primary usage only. Itemized
component credits require explicit class eligibility. A component without a credit
remains payable even when usage is promotional. The planning corpus under
`contracts/hosting-budget-fixtures` is executed through both the generated runtime
parser and real CUE (`hosting-budget-schema.test.ts`). The schema tests run the cue
v0.18.0 that `cueBinary()` from `@hobo/repo-root` resolves, and fail when it is missing.

Quotes require source, currency, account identity, freshness, and a liability end
inside the funded period. Calendar-month rates require their exact billing duration.
Catalog ranking compares exact, nonnegative plain decimal amounts. An explicitly
verified zero ranks as free. Missing or invalid prices rank behind every known price
at equal specificity and priority, and prevent a cheapest-placement claim. Cost objectives with
incomparable raw units require normalized evidence; unsupported objectives fail with
structured remediation. An approved capability manifest supplies port and feature placement. A resource
with a Yard profile requirement also needs a provider-declared product, an admitted Yard
binding, and matching trust evidence. Declared financial policy requires pinned funding
evidence for either form of placement.
Cost selectors require a valid, available price. Without hosting budget evidence,
unpriced candidates are not ranked as free and the decision states that its cost
optimum is unclaimed; this planning result does not reserve a budget. Catalog
prices use canonical decimal strings of at most 128 characters and compare exactly.
A longer or malformed price has no order and satisfies no cost selector.
After eligibility filtering, the planner orders candidates by specificity, then
priority, then price. With hosting budget evidence it uses expected incremental
cost after shared entitlements; without it, it uses available catalog prices and
states that budget was not evaluated. The decision rationale reports this order.
Budget eligibility during planning does not itself create a reservation.
Each `match.Decided` event exposes `financialRouting` with the pricing source,
the ordered ranking criteria, and the IDs of unpriced or unparseable catalog
candidates. `budgetEvaluation` is `eligibility-checked` for hosting quotes and
`not-evaluated` for catalog-only routing; `budgetReservation` is `not-created`
at this stage. `costOptimumClaimed` is false because specificity and priority
precede price. Admission and durable reservation are separate deployment steps.
`CatalogRoutingDisclosure` checks a bounded abstraction of that ordering and
disclosure; it does not prove the TypeScript implementation.

Effectful `deploy()` accepts `config.budgetId` and requires an injected
`SharedHostingBudgetAuthority` with `persistence: "durable-cas"`. The authority resolves
tenant-scoped evidence and atomically reserves the whole plan before the gateway
publishes `deployment.Planned`. Its `hosting.BudgetReserved` fact records both the
deployment artifact hash and the commitment digest through the authoritative reservation.
Identical completed requests return their recorded result; foreign-tenant or changed
payload retries fail. An interrupted admission retains its reservation for reconciliation.
The `(planHash, commitmentHash)` pair binds deployment geometry and financial approval.
`reserve` carries the `intent` (`deploy` or `decommission`), and `settle` the
`outcome` (`deployed`, `decommissioned` or `restored`), so an authority that also
bills deployments does not charge for a teardown or a rolled-back change.
`contracts/hosting-budget-planning.pact.json` records the `resolve` and `reserve` calls,
and `test/hosting-budget-planning.pact.test.ts` replays them through the real gateway.

The shared `hobo.budget-policy/v1` language is authored at
`Manifest.policy.budgetPolicy`, the same policy record used by CI. The trusted
`HostingPlanningInput.budgetPolicy` must pin its complete canonical content.
Tenant, budget, period, revision, funding window, objective and the lower of
the scoped budget and cost-availability profile ceilings are checked before placement. The policy remains in the
commitment evidence and digest. Hosting supplies `work.cost` in `USD.micros`,
`work.duration` in `ms` through the latest quoted liability, and `provider.cost`
in `USD.micros` targeted by the actual billing account, including source egress.
Applicable metrics without authoritative measurements, including
`work.concurrent`, are refused. Strict policies can be planned with conservative
estimates; production admission still requires the native liability proofs below.

Fields ending in `Micros` are integer millionths of the currency. Usage in
`time-ms` is converted to the billing unit of the quote. A month has no fixed
length, so its quote needs `billingPeriodMs`. Usage in any other unit must match
the unit of the quote. An entitlement in `micros` is a monetary credit; one in
another unit must match the quote and covers primary usage only. The commitment
hash covers the evidence and the selected allocations.

The planner is deterministic and greedy in resource-name order; it does not claim a
globally optimal graph assignment. A refusal means this pass could not construct a
funded placement. Actual provider admission, quote revalidation, settlement, and
cross-process races remain the shared authority's responsibility. Provider billing
and live-cloud behavior require separately configured adapters and acceptance evidence.

## Placement criteria

A selector on `region`, `provider` or `cost` reads that property of a definition.
Any other key, such as `capacity` or `latency`, reads the provider's features: a
feature `key=value` gives the value, and a feature that is only the key counts as
present. The numeric operators need a number on both sides.

Affinity and spread look only at resources placed earlier in the same plan, and
resources are placed in name order. An affinity to a class that has no placement
yet excludes nothing. Spread prefers the yard or region that holds the fewest
earlier placements of the same port. `pickN` requires that many eligible
definitions, but the planner still places one. The planner chooses a provider and
a region. Placing the instances of a resource is the runtime scheduler's work.

## Yard binding rows

`matchCapabilityRequirement` uses the rows of a Yard as a filter before the other
gates. Rows remove candidates. They never change the order of the rest and never
admit a candidate that another gate refuses. Only rows for a required profile
apply, but any row that names a product must name one of the Yard's own provider.

Rows have no precedence. Two applied rows that give one realization parameter
different values throw `YardBindingParameterConflictError`. `nonPortableRows`
names the rows that contributed parameters. `realizationParameters` is absent when
no row contributed any.

The matcher does not inspect parameter names. `@hobo/manifest-plan` refuses a
credential-shaped name when it parses a plan, so use locators, not values. An
absent `productId` means that no product was decided. Do not infer one from the
port.

## Published prices

`buildPriceBook` indexes price records that the caller already fetched. It performs
no I/O and needs no credentials. It keeps the newest record for each provider, SKU,
region and unit, and drops records whose amount is not a nonnegative integer of
minor units. A published zero is a price.

`lookupPrice` reports `stale` past the caller's `maxAgeMs` and still returns the
amount with its age. A record dated in the future has age zero. When the
query names a `currency` and the record has another, the status is
`currency-mismatch` and the amount returned is in the record's currency.
`ResourceDefinition.cost` carries no currency. `priceBookCoverage` counts a stale
price as missing.

## Reviewing charges after a placement

The estimate-versus-actual form of `reconcileCost` compares each charged line
with its own estimate through `reconcileEntries` from `@hobo/core/decision`.
The status is `reconciled` only when every line is within tolerance. Lines
that diverge both ways are `mixed`, never netted against each other, and an
amount that cannot be compared is `unverifiable`.

A charge without an estimate is an `unestimated` finding and stays in the actual
total, so the report still adds up to the bill. An estimate without a charge is
`unrealized`. It stays in the estimated total but not in the variance, so a
resource that was never built does not look like a saving. When the observed
window is shorter than the estimate period, the status is `insufficient-window`.
An actual in another currency gives `currency-mismatch`. Both return the totals
without a variance or findings. The mixed totals are plain sums without conversion,
so do not show them as an amount. Amounts are integer minor units.

Pass the authorized account’s recorded offer, measured usage, dated charges and
final statements to `reconcileCost({period, baseline, asOfMs, notifyAboveMinorUnits})`.
Use integer currency minor units, inclusive start and exclusive end timestamps
and opaque references. A line ID is unique per provider. Discounts and refunds
are signed reductions. Include a discount’s inclusive creditStartsAtMs and
exclusive creditExpiresAtMs to verify eligibility at the effective time, even
if posted later. Replay the projection with the complete ledger after a
correction. Never sum its reports across revisions.

Statement counts and amounts must match. Each expected charge requires a
line in the same category. Supply an explicit zero for an included service
or an unused allowance. Unmatched lines include the reason
and currency. A comparison needs complete nonoverlapping periods for the same
deployment, service level, currency, duration and measured workload. A positive
savings figure means the newer period cost less. The opt-in alert is a decision
for the owner’s notification layer. This pure in-process projection neither
sends messages nor changes a provider or persistent contract.

Run `node model/check-placement-review.mts` with Z3 for the signed ledger
induction step, duplicate suppression, savings guard and strict notification
threshold. Three mutations must produce counterexamples. These obligations
assume unique provider line identities and truthful signed amounts. The
TypeScript projection uses the existing reconciliation input and output
types. The consumer tests in `test/cost-reconciliation.test.ts` exercise
two providers, the grant boundary, late lines and partial statements. The
projection introduces no Protobuf or CUE transport change.

## Durable hosting movement

`createHostingTransitionCoordinator` turns an approved placement into journaled
prepare, shift, verify, retire and settle operations. Each mutation is claimed by
CAS before I/O and uses one attempt. A lost acknowledgement retains its financial
hold and schedules independent observation; loading a journal performs no effects.
The adapter contract must prove operation idempotency or writer fencing, and every
mutation rechecks authoritative policy and the funded execution window.

Production adapters set `requiresDestinationLiabilityProof`. Every destination
resource then needs an approved `destinationLiabilities` record that binds the
provider, account, resource artifact, native evidence reference, maximum charge,
and expiration. Only a provider-funded zero-cost entitlement or an enforceable
finite native term qualifies. Instance limits, forecasts and a local cleanup
timer do not bound provider billing. The term must fit inside the funded horizon
and cover a prepare or shift operation's deadline. The production adapter verifies
all resource proofs before the first mutation, and progress requires independently
observed records matching the approval.

Source retirement alone cannot release the destination's financial exposure.
Settlement additionally requires `destinationLiabilityFinalized`: a surviving
target is provider-funded or its entire finite term has been finally paid.
An unfinished metered term keeps the reservation across process restarts until
final evidence arrives. A deployment without a native bound is refused before
allocation; the coordinator does not imply an unlimited operating entitlement
from a completed migration.

Existing source exposure is also immutable approval data in `sourceLiabilities`.
The production adapter checks every source resource against its actual provider,
account, artifact and native term before preparation or decommission retirement.
An optimistic retirement deadline cannot bound a source that keeps billing after
a lost response. Source and destination maximum charges together must fit the
same financial reservation; duplicate source resources and proof reuse across
resource incarnations are refused. Each account's combined exposure must also
fit its own pinned payer allocation; global headroom cannot fund another account.
The source's `sourceIncarnationId` pins its original lifetime, while the target's
transition ID names its new lifetime. Recreating identical content cannot reuse
an old lifetime's native names or authorize a delayed deletion of the replacement.
An initial deployment may declare an empty
source inventory, and the adapter contract commits whether source proof is
required. Previously unbounded source spending cannot retrospectively acquire
a hard cap from a migration request.

`intent: "decommission"` is a separate funded lifecycle for `down`, including
after a previous move settled. It requires explicit interruption approval and
trusted quote resolution with decommission intent and the incumbent plan/lifetime.
Approval may declare a zero availability floor. It runs retire → final usage → settle,
with no fictitious healthy destination or routing shift. Fresh scoped source
retirement is required; an absent source has no serving latency or capability
to report. Cancellation before retirement stops destructive I/O and retains the
hold for unused-liability reconciliation. Once retirement was dispatched,
cancellation continues observation and settlement and cannot recreate the source.
The same holds after retirement is confirmed: cancelling while only the final
bill is outstanding never records the source as intact.

Cancelling a first install removes it, and no earlier version can serve again. Its
`RESTORE` and `SETTLE` finish without a healthy source only when the owner requested
the cancellation, the plan names no source lifetime or liability, and the fresh
observation reports both `sourceEmptyByPlan` and `targetRetired`. `SETTLE` also needs
the confirmed cleanup and the final usage. An adapter sets `sourceEmptyByPlan` only
from the approved source artifact, never because a source cannot be found. Every
other restoration still blocks while its source is unhealthy or gone. The budget
authority receives the outcome `restored`: the approved source state is back, and for
a first install that state is empty.

A `RESTORE` whose deadline passes before it is dispatched becomes `BLOCKED`. The next
`cancel` or `restore` call replaces it with a new operation and a fresh deadline,
because it never reached the provider. A dispatch of the old operation that races with
this loses the sequence check and sends nothing. A dispatched `RESTORE` is never
replaced. As for any restoration, an expired quote or horizon does not stop the new
one, but the held reservation and the authorization are checked again.

A final bill can arrive after `maximumObservationAttempts` settlement checks. A
decommission whose source is confirmed retired, or a removed first install, then
stays `RECONCILING` with its hold and stops scheduling checks. Each later
`dispatch` or `observe` call reads the provider at most once per
`observationBackoffMs`, never deletes again, and settles when the final usage
arrives. Every other operation that exhausts its
observation budget becomes `BLOCKED`.

Incomplete idempotent provider operations can use the explicit
`resumeMutation(transitionId)` command. Approval must set
`maximumMutationResumes` (default zero, maximum ten), and the adapter must expose
the same durable `ResourceMutationJournal` that guards its non-idempotent HTTP
substeps. A fresh independent pending observation, current funding/policy and
owner fence are checked before another single attempt. Operation ID, digest and
financial hold stay fixed; the resume counter and deadline are journaled, with
the deadline bounded by quote expiry and the funded horizon. Native creates
cannot be repeated after an uncertain claim. Restart only observes a saved
resume intent; it never silently repeats the mutation. Mutation effects include
storage/event emission for the write journal, while observation's storage effect
is read-only.

The coordinator can adopt the gateway's existing hold through
`existingReservationId` and `financialPlanHash`. Adoption requires `targetPlanId`
to equal that original gateway DeploymentPlan's immutable `sha256` artifact hash;
a hold cannot fund a different target artifact. The shared authority atomically
binds that hold to one execution digest, so another transition cannot reuse it.
Cancellation between operations schedules compensation; cancellation during an
uncertain mutation keeps observing. Definitive absence means the adapter proved
no matching operation can still apply, and leads to compensation rather than a
mutation retry. Restored service retains outstanding target costs until cleanup
and final usage are positively observed and settled by the financial authority.

An adapter that cannot reach its provider reports `pending` from `observe`, or throws
an error classified as `transient`, never `absent`. An unclassified error counts as
terminal and blocks the transition. An empty `intent` means a move. `requiresSourceLiabilityProofFor`
must be a pure lookup in the adapter's own catalog without I/O. The contract digest
records only that the function exists, so `contractId` must change with the catalog
or the policy behind it. After the authority claims the execution, the coordinator
reads the journal again before it schedules an effect, because a cancellation or
another worker may have moved it meanwhile.

Workload `EffectSpec` and `ResilienceProfile` declarations are hashed into approval
independently of movement topology. A stateless service may perform irreversible
external actions; that does not itself mean storage is being moved. Declared
replicated or single-writer movement requires checkpoint/checksum evidence, and
single-writer movement additionally requires fencing and ownership epochs.
Once a destination accepts writes, reversal requires a proven safe reverse transfer.
Positive source retirement evidence prevents reactivation even when its surrounding
operation reports a failure. The adapter Pacts describe consumer expectations;
these tests do not attest behavior of a live cloud provider.

## Continuous Delivery plane (attested apply)

`src/cd/` is the **workload-attested, secret-free-by-construction** apply path
over a Gatekeeper-approved resolved Deployment Set — not an Argo-style controller.

Both **`mode: "simulate"`** (offline equip) and **`mode: "live"`** (injected
`IacProvider` / `Executor`) share the same contracts: attestation, short-lived
scoped credentials, Executor sandbox, secret-free status/diff, progressive
composition, and failure disposition.

1. **Resolved Set** (`createResolvedDeploymentSet`) — post-Matching plan + Gatekeeper allow.
2. **Attested apply worker** (`createAttestedApplyWorker`) — SVID + launch measurement;
   short-lived scoped credentials per resource, revoked after each step; no ambient keys.
   Live mode fails closed without injected IaC/Executor.
3. **Secret-free status/diff** — references only (`secretRef:` / `valueRef:`); closes
   ServerSideDiff-class leaks. Status after apply returns recorded scrubbed projections.
   Output keys such as `__proto__` stay data in the secret-free outputs record.
   A value becomes a `secretRef` when its key looks secret-bearing or its text
   matches a known credential format. Other text under an ordinary key is kept, so
   name secret outputs clearly. A nested object or a list becomes a `valueRef` with
   its hash. A diff summary that matches a known credential format becomes a
   `secretRef` string.
   `assertSecretFree` accepts any key that ends in `Id`, `Ref`, `Hash` or `Digest`
   as an identifier, but still checks its value for known credential formats.
4. **Progressive composition** via Harness OpenDelivery (flag ramp ± gateway weight ±
   auto-rollback on SLO/Golden). Rollback zeros flag percent, gateway weight, and
   activates kill-switch. Optional residual analysis adapters (Flagger/Argo-shaped HTTP)
   are complete fail-soft ports.
5. **Failure path** — Incident → default **A2H** handoff (typed package + deadline
   obligation); opt-in self-heal only inside an ADR-0076 lane, proposing a Delta that
   re-enters Gatekeeper + Harness (never baseline mutation). Unknown blast radius
   fails closed to A2H.

```ts
import {
  createContractAssertedCdFixtures,
  createContinuousDeliveryPlane,
} from "@hobo/control-plane";

const fx = createContractAssertedCdFixtures({ tenant: "acme" });
const plane = createContinuousDeliveryPlane({ mode: "simulate" });
const result = await plane.deliver(fx.set);
// result.apply.principal.attestationState === "attested"
// result.apply.secretFree === true
// result.apply.activeCredentialsAfter === 0
```

CLI: `hobo cd status|logs|rollback`, `hobo incident status|open` — each drives
the shipped plane (real deliver events for logs; real A2H/self-heal dispositions).

## Architecture

- **Ownership** (`src/orchestrator/ownership.ts`) — one fold decides who holds a
  deployment. The Gateway, `claimDeployment`, `readAccessibleDeployment` and
  `deploymentViewProjection` all use it. The account that first deploys holds it, and
  `deploy` and `runOrchestrator` refuse everyone else with `UnauthorizedCommandError`.
  `runCompensation` refuses every account that cannot read the deployment, before it
  records or destroys anything. A run that was admitted finishes, its own
  rollback included, even if a claim is accepted meanwhile. A host that starts a deployment without `deploy`
  records its holder with `holdDeployment` first. After a teardown the next call records the
  holder again, so the journal shows that the deployment is in use. Record claims with `claimDeployment`, which checks
  the caller. A claim for another account only names it as `owner`: nothing changes
  for the holder until that account, signed in, claims the deployment itself. That
  claim is recorded with `accepted: true` and makes the account the holder. Until
  then the account that made the claim can correct it. Use `readAccessibleDeployment`
  for reads. It returns no events to an account that does not hold the deployment, or
  to another tenant. Every account in the tenant can read an anonymous deployment
  that nobody has claimed, an imported one that nobody has deployed, and one whose
  holder's identity has been erased. An account that has offered an anonymous
  deployment to another keeps its access until the offer is accepted. Pass `identity`
  (the account's token issuer and tenant) in the scope or context when you know it. It is
  recorded with the holder, also when the holder was recorded without one, and from then on an account with the same name from
  another issuer or tenant, or one without an identity, is refused. Only an account from
  the same issuer and tenant can accept an offer that recorded an identity.
  Use `MACHINE_ACCOUNT_PREFIX` for the id of an operating system account that runs
  HoBo without a sign-in. Such an account never carries an identity and cannot be
  named in a claim or offer its deployment. A signed-in account takes over with
  `claimMachineDeployment`, which records the new holder and its identity in one
  event, in the tenant that already stores the deployment. Before you call it, check
  that the operating system account running the command is the one you pass as
  `machine`. A sign-in must refuse a subject for which `isMachineAccount` is true.
- **Gateway** (`src/gateway/`) — command ingress. Authorizes the
  principal, turns a `Deploy` command into facts, and serves read models.
  `authorize` checks only that the command names a principal that is not `system`.
  The host must authenticate that principal first. The ownership check is separate.
  Commands are never stored; only past-tense events are appended. With a
  `tenantQuota`, `deploy` claims one `deployments` unit before it records
  anything, and throws `DeploymentQuotaDeniedError` when the tenant is at its
  limit, has no limit or is closed. The PostgreSQL authority in
  `@hobo/economics-broker` fits the port. Give the same `tenantQuota` to
  `runOrchestrator`: a deployment that was rolled back holds no unit, `deploy` only
  plans it, and the orchestrator claims a unit before it reopens it. A deployment
  holds one unit through retries and updates. A rejected first plan gives it back. After a teardown has recorded `deployment.RolledBack`,
  call `releaseDeploymentQuota`; otherwise the unit returns at the next `deploy` of
  that deployment. Without a `tenantQuota` nothing is limited.

  The quota does not cover everything yet. A budgeted hosting deployment keeps its
  unit after it is decommissioned, because that is recorded on another stream, so
  do not set `tenantQuota` for budgeted hosting. If `deploy` fails before its
  request is recorded, the unit stays with that deployment ID until the ID is
  deployed again. If the orchestrator claims but cannot reopen, because it
  failed or a concurrent `deploy` moved the journal, it stays until that
  deployment has run and been torn down. Imports hold no unit until their first `deploy`, and CD and
  release streams do not pass through `deploy`.
  `deploy` also decides whether a public application may be deployed, with
  `evaluateDeploymentRelease` from `@hobo/policy`. It applies to a manifest that
  declares a `release` annotation, or that uses an image repository a published
  release record names. `publishRelease`, `stopRelease` and every admission are
  facts on one stream, so a stop and the last free place are decided in order. A
  refused deployment records nothing. A deployment that was admitted and is still
  planned passes again with every bundle it was admitted for after a stop, an expiry or a change of
  record. A different bundle is checked again, and so is a deployment that was torn
  down. Every image must name its `sha256` digest. Before a teardown on another stream, use
  `const vacate = await captureReleaseVacancy(store, subject)`. Call `await vacate(canVacate)`
  only after teardown succeeds. Each retry checks the original admission sequence
  and asks `canVacate` whether the teardown still holds. `vacateRelease` is the
  immediate form for a caller with no intervening work. A caller that does not go through `deploy` calls `admitRelease`,
  and its `withdraw` when a new install is then refused, which frees its place. An
  install keeps its place until it is torn down.
- **Store** (`src/store/`) — the core **EventStore** port (an append-only event
  store) backed by runtime-local's sqlite engine in tests (Decision D6). The
  aggregate write path runs as a single-writer **actor** via the ActorHost lease.
- **Projections** (`src/projections/`) — built on `@hobo/data-cqrs`'s `defineProjection`.
  The **DeploymentView** read store rebuilds from zero; a **snapshot** is only a
  cache, never a source of truth. Emits `projection.*`.
  The **credential-audit** projection folds `identity.Issued`, `identity.Rotated`
  and `identity.Revoked` with the token, session and connection families; an SVID
  revocation lands on the correlation timeline and counts toward `revokeCount`.
  See [Credential audit](#credential-audit).
  The **topology view** folds the deployment stream into the bindle, its resources
  and the yards they use. Its edges are dependencies and placements. It does not
  show traffic routes. A placement in an earlier plan stays in the view after a
  later plan moves the resource.
- **Registry** (`src/registry/`) — a catalog **projection** over provider
  `capabilityManifest()` publications (Decision D2), plus the `PlannerRegistry`
  the Planner consults. Manifest installs append `resource.DefinitionRegistered`
  and `resource.DefinitionUpdated` beside the provider snapshot in one journal
  write. An update names the prior definition hash. A change to the
  port, or removal of an advertised feature or region, requires a new definition
  alongside the old one. Historical provider registrations replay as before.
  A recorded definition without a port is dropped and the others are kept, but an
  invalid implementation ID stops the replay. Provider defaults have specificity 10,
  so an explicit definition can outrank them. A provider in `base` replaces the
  recorded one with the same ID.
  Provider approval still gates matching, and `match.Decided` records the
  catalog hash after applying compatible revisions. `resourceDefinitionRevisionFacts`
  accepts two identical prior definitions with one id and throws
  `DuplicateKeyConflict` when they differ, rather than revising against the last.
- **Planner** (`src/planner/`) — the pure function
  `plan(bindle, config, registry) → DeploymentPlan` (6 steps): lower manifest IR →
  `ResourceIntent`; collect bind-edge DAG; resolve a Resource Definition per
  resource (recording `match.Decided`); capability negotiation via the provider
  `Capability.satisfies`; region/colocation; min-cost objective ranking with a
  stable tiebreak. Unsatisfiable resources emit `deployment.PlanRejected` with a
  machine-readable remediation.
- `parseProfileDefinition` refuses a definition whose `inapplicableChecks` its own
  facts contradict, or that names a check no product may excuse. The list then
  reaches the trust gate through `toSelectionCandidate`.

- **Executor** (`src/executor/`) — `createInProcessExecutor` runs preview, then
  apply or destroy, through the injected `IacProvider`. It runs in the host process
  and isolates nothing. It never reads `process.env`. It refuses credential-like
  names only in the `ambientEnv` that the caller passes, and undeclared targets only
  in `egressAttempts`. The resource actor passes neither.
  A result states `sandbox.ambientCredentials` only for a run that was given an
  `ambientEnv`: `true` when a credential-like name was found, `false` when none
  was. Without one the field is absent and the output line says `unchecked`. `createInProcessCredentialBroker` is for development: a credential ID
  is derived from its scope, so it repeats, and `ttlSeconds` is not enforced.

### Records: parse, don't validate

Records, messages, data shapes, and objects are defined in protobuf
(`data-models/cloud.proto`) with CUE constraints (`data-models/cloud.cue`). The
TypeScript domain types are **parsed derived types** (parse, don't validate): the
constructors in `src/plan-types.ts` are the only way to build a plan value, so
downstream code never re-validates a raw record. Before each append
to a fenced stream they read its fence with `loadFenceToken`, which asks a store's
asynchronous `loadStreamHead` when it has one, as the PostgreSQL stores do, and
otherwise its `getStreamHead`. The orchestrator, compensation
and compose review index plan resources with `resourcesByName`, which throws
`DeploymentPlanError` for two resources with one name instead of keeping the last.
Merged Yard binding realization parameters are a null-prototype record, so a
parameter named `__proto__` stays data.

### Event catalog

`deployment.Requested` · `match.Decided` · `deployment.Planned` ·
`deployment.PlanRejected` · `release.Published` · `release.Stopped` ·
`release.DeploymentAdmitted` · `release.DeploymentVacated` ·
`provider.Registered` · `provider.Approved` · `provider.Rejected` (per-resource subjects like
`match.Decided:<resource>` are carried in the fact body, since the core envelope
type pattern forbids a colon in the type string). The package entry exports
`MatchDecidedSchema`, the generated protobuf descriptor of the `match.Decided`
body, for consumers that encode or decode it.

`subject.ErasureRequested` rewrites no event, and the deployment and topology views
do not act on it. A reader that shows people calls `foldErasedSubjects` and redacts
those subjects itself.

## Credential audit

`credentialAuditProjection` keeps one row for each correlation. The key is the
envelope's `correlationId`, then the one in the data, then `grantId`, then the
stream ID. An event is therefore never dropped for lack of a correlation.

- A use after a revocation is counted, but the grant stays `revoked`. A use or
  revocation without a grant event still creates the grant row.
- `grantCount` counts grant events, not distinct grants. `migrationEventCount`
  counts only migration events that carry a `migrationId`.
- The timeline is in fold order. Sort by `seq` for log order.
- `secret.Accessed` with `plaintextPresent: true` makes the fold throw. The event may
  carry a reference and a version, never a value.

`compactCredentialAuditStream` never drops an event of the identity, token, session,
connection, config or secret families. It drops other events older than the floor,
which is 2555 days (seven years) by default. An event exactly at the floor is kept.
`CREDENTIAL_AUDIT_RETENTION` repeats the constant of the same name in
`@hobo/identity-core`, because this package does not depend on that one. Change both
together.

## Gates

```sh
unset NODE_OPTIONS
pnpm --filter @hobo/control-plane run build      # tsc
pnpm --filter @hobo/control-plane run test       # vitest
pnpm run architecture:guard              # boundary/records/PACT evidence
```

This workspace is internal to HoBo.

## Replaying provider behavior

Use `featureMatcher({ port, features })` from `@hobo/core/provider-mapping` for declarative negotiation. A provider with custom matching supplies a versioned `implementationId` such as `acme/compute/v1`. Pass installed providers to `createEventBackedRegistry({ store, streamId, implementations })`. Replay requires one matching implementation with the same provider, version and catalog definition. An unavailable or ambiguous implementation keeps the provider held. Events contain only data. Existing registrations without implementation IDs retain feature negotiation.

Executable registrations retain a digest of the published documents alongside each implementation ID. A changed bundle or a missing digest leaves that provider held even if the version and ranking facts still match. Declarative providers continue to replay their recorded feature lists.

## Review a Compose application

Use `planCompose(text, authority)` from `@hobo/control-plane/release`. Pass a JSON export with at most 64 services and 256 KiB. Choose tenant, project and environment in the authenticated controller. Its registry and placement policy select destinations. The trusted `roleFor` inventory must confirm each name and immutable image digest as web, worker or database. Never take this decision from an uploaded file. Confirm exclusive durable storage with `acceptsVolume` for the selected destination and region. Keep planning free of shell execution, provider calls and secret resolution.

The supported subset uses one published TCP port per web service and private workers and databases. Every database requires a named mount. Declare volumes with empty settings. Declare owner-store names as external secrets and reference them by name on services. Dependency conditions may require start or health. Resolve every rejected field before applying. Compare two reviews with `changedComposeResources`. An image revision changes the approval digest while the store keeps its tenant, project, environment and volume identity.

The existing Bindle and deployment-plan contracts carry the graph. CUE generates the leaf validators from `data-models/release.cue`. This is an in-process transform with no additional wire or event family. Run `node model/check-release-order.mts` with Z3. The SMT obligations establish the base, extension and no-cycle steps for paths whose edges strictly increase rank. Weakening strictness admits a self-loop. The placement test checks all 64 directed, loop-free, three-service graphs against actual returned ranks. That bound does not prove the TypeScript implementation for arbitrary inputs.

## Start or stop a reviewed application

Use `reconcileRelease(controller, text, authority, approval, action)` from `@hobo/control-plane/release`. Save the same reviewed JSON and placement inputs for retries. Approval binds the plan digest, an immutable generation slug and the publication expected at the destination. Derive the actor and tenant from the authenticated session. The controller's authorization decision must cover the exact action, deployment, generation, plan digest and expected publication. Grant inspection separately. Keep credentials in the owner store.

1. Start with `apply` and the approved generation. The release acquires a deployment lease and records a plan in an attempt-specific EventStore stream. It records intent before each private operation. Key service instances by attempt and resource. Key durable stores by their stable volume ID. Run probes in dependency order. A negative probe leaves any previous route in place.
2. Use `readReleaseProgress` to display recorded facts. A recorded publication is historical. Read the current dispatch table for live routing. After disconnection, repeat the same apply. It reconciles an uncertain publication from the host, resumes outstanding work and checks already published resources. A changed digest or altered predecessor requires fresh review.
3. Review `previewReleaseCleanup`. Abort an unpublished candidate with `abort`, remove a superseded generation with `retire`, or stop the active generation with `stop`. Supply the current publication each time. Stopping requires the exact generation's publication ID. Cleanup works in reverse dependency order, resumes on interruption and retains volumes and external references. Review retained charges with the provider.

Before withdrawing a route or discarding a service, cleanup records the first affected service as `removing` in the release journal. Once this intent commits, an interrupted cleanup can resume and the same generation cannot be applied again. A crash between recording intent and withdrawing the route can leave the previous route active. Check live routing and repeat the approved cleanup. Start a new generation to redeploy. Journal entries from older releases without explicit removal intents remain readable.

Run `node model/check-release-cleanup.mts` to check the cleanup invariant and four weakened variants. The model assumes a durable ordered journal, fenced effects and authorization for the exact release attempt. It covers one generation and allows a lost publication acknowledgement.

For a single SQLite station, `openReleaseStation(db, review, host)` returns the driver and `route(publishedPort)`. Dispatch only a non-null result to its exact attempt, service and target. Synchronous host callbacks materialize or discard local records using the same connection. Use their supplied owner and the service name for identity. Keep network calls outside transactions. The station retains each observed fencing token even after a failed effect, probes again during publication and atomically swaps all routes. Use `station.releaseLeases(journal, clock)` with a durable CQRS actor lease journal and the same advancing UTC clock that the journal uses. The host must guarantee exclusive ownership for the grant lifetime. A new epoch fences prior controllers even after restart. A clock reversal, expiry or release invalidates the current grant. Retry with the same approved generation if the 30-second grant expires. A remote driver must independently enforce fences and publication compare-and-swap, isolate pending resources from traffic and active data writes, and remove only matching inactive ownership. The local exercise establishes no cloud-provider availability.

The controller reuses `deployment.Planned`, `resource.Provisioning`, `resource.Provisioned`, `deployment.Deployed`, `resource.Destroying`, `resource.Destroyed` and `deployment.RolledBack` with the existing event contracts. The planned event carries the prior publication in envelope metadata. Replay checks tenant, version, sequence, execution and approved plan. SQLite tables are private to this adapter. `test/reconcile-release.test.ts` exercises the controller, journal and station contracts, including every interruption in initial apply and stop. Run `node model/check-release-isolation.mts` with Z3 for inductive preparation, probe and publication safety and four counterexamples under weakened conditions. The model assumes atomic host operations and correct lease fencing.

For stations with `@hobo/control-plane/recovery`, scope the volume store to the authenticated tenant. Match each retained resource's `volumeId` and region to an allocated or adopted exclusive volume with a reviewed backup policy and charge estimate. Before mounting, confirm the volume revision and supply the persistent workload identity. Keep the same volume and workload IDs on image-only changes. Refuse an overlapping writer. Perform storage operations outside the dispatch transaction and verify their results during the private probe.

## Connect private consumers

Use `openPrivateDatabase(db, review, database, authority)` for the in-process `binding.sqlite-private/v1` adapter. Require an authorized management session and explicitly confirm a private path for each consumer before provisioning. The database must have no public route. Only directly dependent web and worker services at the same provider and region can bind. Recheck the trusted execution identity and deployment at each read and write. Give a consumer its session only. Keep the manager, connection and authority in the station.

Call `rotate(null, healthy)` to enable a new store, then supply the current generation to rotate again. The typed capability references identify individual consumers. The SQLite write/read probe and both consumer checks must succeed in one transaction. A failed check restores the old grants. Pass the reviewed generation to `disconnect` to revoke access while retaining records. Reconnect with a new grant. No connection string is issued. This local profile does not establish a private network between hosts.

The existing manifest capability-binding parser owns the in-process profile and endpoint shape. SQLite grant and record tables are private implementation state. `test/private-database.test.ts` checks scoped access, revocation, stale consumers, rollback and retained data. `node model/check-private-rotation.mts` uses Z3 to verify revocation, failed-rotation stability and subject isolation against four mutations, assuming distinct generations and authentic identity.

For a release change, call `transfer(previousPlanHash, currentGeneration, healthy)` on the new manager. Require an explicit `canTransfer(deployment, database, from, to, generation)` approval. The old revision immediately loses management access to the successor grant. Transfer grants inside the station's synchronous `transition(next, previous)` callback on the same SQLite connection. Check the candidate references passed to the health callback under the corresponding execution identities. Return true only after storing the replacement references. Throwing from the transition rolls back both the grant change and the route swap. Disconnect in the same callback when stopping.

## Run a daily worker

Use `openWorkerSchedule(db, review, spec, host)` on a private worker. Supply a distinct schedule name, worker name, service identity, IANA time zone and a 24-hour `HH:mm` time. The trusted host supplies a HoBo queue, clock with timers, and authorization for the plan and execution identity. Reserve each schedule's queue for this controller. Reopen with the same settings and plan after a restart. Use a new name for a replacement after stopping the original.

Call `tick(run)` on timer delivery and reconnect. Offline time coalesces to the latest due wall day. A missing spring-forward time is skipped. The two fall-back times share one local date key. Runs cannot overlap. Preparation receives the stable occurrence key and an abort signal. Limit preparation to repeatable work. Return a synchronous function that commits the effect on the supplied SQLite connection and returns true. An exception rolls back the effect. A 30-second deadline and two retries spaced a minute apart bound the work. A stale attempt cannot commit. For outside systems write an outbox record in this transaction and require destination idempotency on the same key. The commit guarantee only covers this database.

Use `view()` for executor, previous result, attempts, redacted failure, recovery action and next wake in epoch milliseconds. Use `cancel(day)` for a single occurrence or `stop()` to retire the schedule. Late callbacks cannot commit. The timer port offers no deletion primitive. A cleanup wake at lease expiry drains remaining queue deliveries without running a stopped worker. A reopened scheduler checks shared ownership every 200 ms while preparing and immediately before committing. Cancellation signals are cooperative. Terminate uncooperative execution in the host.

The adapter uses existing kernel timer and queue contracts. Its SQLite cursor and effect receipts are implementation state. `test/scheduled-worker.test.ts` covers clock discontinuities, interruption and ownership of one effect. `node model/check-worker-occurrence.mts` checks all reachable states for one occurrence with three attempts, four mutants and a successful last-attempt witness. The model checks an armed retry for every outstanding delivery lease and abstracts actual timer dispatch, wall-clock conversion and the worker implementation.

## Review settings before restart

Use `openReleaseSettings(db, review, authority)` for one deployment. Stage project defaults as a snapshot for this environment, then apply environment and service overrides. A declared external reference in the Compose service supplies a runtime service default. Use an explicit service change to replace it. Each edit has a level, an optional service at service level, a name, a build or runtime phase and an `owner://NAME` reference. A null reference removes the override and exposes the next inherited default. Build and runtime use separate names and origins.

The trusted owner-store adapter returns only the permitted deployment and monotone version for each consumer and phase. It must never resolve values here. Missing references and grants for other deployments block apply, including production references in previews. Preview the edits with `preview(changes)`. Review affected services and reasons, then approve the returned digest. `apply(changes, digest)` rechecks the plan, previous revision, reference versions and authorization under the writer lock. A build change requires a rebuild. Runtime-only changes need a restart. Preview an empty edit list to capture owner rotations, or pass `"undo"` to restore the previous set of reference identities at currently permitted versions.

Use `deliver(service, activate)` to write the service's activation request in the same SQLite transaction. Return true after recording it. Pending changes coalesce at the latest approved revision and a rebuild takes precedence. The controller checks the canonical snapshot against its approval digest on replay and before delivery. The trusted handler receives reference metadata only. Use the deployment, service and revision as the downstream idempotency key. A refused or failed handoff remains pending.

This in-process controller reuses the CUE owner-name rule from the release plan. Configuration history and pending work are adapter-local SQLite state. `test/release-settings.test.ts` checks activation, stale review, scoped inheritance, rotation, undo and canary redaction. `node model/check-settings-approval.mts` checks revision exclusion, scope isolation and override precedence against four mutants. Digest collision resistance and the authority's metadata are assumptions.

The release consumer test exercises the complete in-process flow from a reviewed settings change to dispatch, a worker commit, web read, retry and stop. It verifies one route, a revoked reader, retained records and no pending jobs.

The model checks under `model/` import their runner from `@hobo/model-check`
by package name, not from the repository's `scripts/` through `../`.

## Export, close and erase a tenant

`@hobo/control-plane/tenant-lifecycle` keeps tenant data erasable in an append-only journal. `createTenantLifecycle({ journal, keys, wrapper, operator, clock })` returns a sealed `store`. Give that store to the Gateway and the Orchestrator in place of the journal. Event bodies, metadata and human actor IDs are encrypted with AES-256-GCM before they reach the journal, its replicas or its backups. Every tenant has its own data key. Every person has another key within the tenant. The `TenantKeyWrapper` encrypts data keys with a secret that the owner holds. The `TenantKeyStore` must live outside the journal and outside its backups.

| Call | Effect |
| ---- | ------ |
| `close(tenant)` | Refuses all later events from the tenant. `closureBlockers` keeps a tenant open while it still holds resources, so tear those down first. A tenant with no key and no events, for example a mistyped name, is refused with `tenant-unknown`. |
| `export(tenant, write)` | Writes one JSON line per event and records the count, the last position and a SHA-256 digest of the lines. |
| `erase({ tenant, confirm, statement })` | Destroys every key of a closed tenant. `confirm` repeats the tenant. `statement` is `backup:<export digest>` or `waiver:<reason>`. An export that misses a later event, or that the operator's key did not seal, is refused. So is a tenant with no key and no events. |
| `processErasures()` | Handles each `subject.ErasureRequested` event: destroys that person's key within the requesting tenant and records a `subject.Erased` receipt for that request. A request that fails, or that the tenant's key did not seal, is listed in `failures` and does not stop the others. |
| `reconcile()` | Repeats erasures and closures that only the journal or only the key store remembers. Run it after either one is restored. |

Replaying the journal or restoring an old backup returns the same ciphertext, and the key is gone. An erased person reads as `subject:<digest>` and the surrounding deployment facts stay readable. The events of an erased tenant keep their position, sequence and pseudonymous actor, and read as `tenant.EventErased` with no data, so paged readers and stream heads are unaffected. Exporting an erased tenant is refused. Receipts are sealed under the operator's own tenant, which cannot be closed. A receipt that the operator's key did not seal is ignored.

A receipt states what is still readable. `unsealedEvents` counts plaintext events written before the store was sealed. `residualEvents` counts events that still name the person, for example inside a longer text. It is absent when the count was impossible, which happens when the receipt is rebuilt after a restore. Within an event, exact matches of the ID of a person in that event's own actor chain are sealed automatically. Declare any other personal field with `personalData`, including a person named by somebody else's event. Use `tenantErasureComplete` and `subjectErasureComplete` before telling anyone that the data is gone.

These parts stay readable after an erasure: tenant, stream, project, correlation and causation IDs, event types and timestamps, and the pseudonyms of the people an event concerns. Do not put personal data in the others. The request event keeps the ID of the person it is about under the tenant key until the tenant is erased, and `residualEvents` does not count that field. A closed tenant still accepts these requests. Snapshots are refused because they would copy personal data. Effects are refused unless `admitEffect` accepts them, because their payloads are stored in the clear. Backups of the key store can bring a destroyed key back, so expire them on the schedule you promise for erasure.

An append that a closure overtakes is rejected with `tenant-closed`, although its ciphertext may already be stored. Treat it as refused. When the key store cannot confirm the closure after the commit, or cannot open a replayed event of the batch, the append fails with `append-unconfirmed`: the events are stored, so read the stream before deciding.

Sealed events list, by pseudonym, the people whose keys they use. If the key store loses the key of a tenant or a person who already has sealed events, appends that need it fail with `key-missing` instead of starting a second key: restore the key store. To check this, the first event of a new person after a start scans that tenant's history once per process: about 1.4 seconds for 30,000 events on PostgreSQL, and proportionally longer for more. The operator's key is created before the first tenant key, so every backup that holds a tenant key holds it too. If no backup holds the operator's key, configure a new `operator.tenant` and run `reconcile()`. It repeats every sealed erasure request, but closures and tenant erasures that only the old receipts remember must be repeated by hand. Then `close` and `erase` the old operator tenant with a waiver, because until then a read across all tenants stops at its first receipt with `key-missing`. That makes the old receipts unreadable for good, so do it only when no backup holds the key.

Sealing makes a payload about a third larger, so the journal's 1 MiB event limit admits roughly 750 KB of data, or 580 KB when one personal field holds it, because personal fields are sealed twice. Let requests in flight finish before switching an existing journal to the sealed store, because a retry across the switch does not match its earlier plaintext idempotency key.

`createTenantRecoveryService({ journal, lifecycle })` runs with a journal that backs itself up, such as the PostgreSQL fleet store. Each `tick()` advances the backup schedule and processes erasure requests. It reconciles when it starts, after a restore, and whenever the writer in the journal's report changes. When erasure cannot run, for example while the fleet has no writer, the tick still returns the journal's report and sets `erasures.unavailable`. A receipt or key store record that could not be read stays in `failures` on every tick until a later reconcile clears it, so alert on both.

Export, closure, erasure and the custody scan read the whole tenant history, however long, through `readJournal` from `@hobo/core`.

`data-models/tenant_lifecycle.cue` constrains the stored records and `test/tenant-lifecycle.test.ts` exercises the behavior.

## Audit trail

`@hobo/control-plane/audit` shows the owner of an organization who did what, when and to which resource. `openAuditTrail({ tenant, organizations, journal, deployments })` takes the `openOrganizations` of the signed-in person, the event store that holds the organizations and the one that holds the deployments. Pass it a search made with `parseAuditQuery`:

```ts
const trail = openAuditTrail({ tenant, organizations, journal, deployments });
const { events, older } = await trail.search(
	organization,
	parseAuditQuery({ actor: "ada", resource: "shop", from: "2026-12-01T00:00" }),
);
```

- `actor`, `resource` and `action` match any part of the text shown, in either case. `from` and `until` are UTC minutes and include both ends. `credentials: true` keeps the events of `credentialAuditProjection`.
- A page has at most 50 events, newest first. Pass `older` as `before` for the next page. New events do not move the pages.
- Only an owner can search. An operator or viewer gets `forbidden`, and anyone else `not-found`.
- The trail holds the changes to the organization, the requests and decisions of its capability reviews, and the deployment and recovery-evidence events of its projects. A project now in a workspace also shows its events from before any organization held it. One that was removed keeps the events from while it was assigned, so removing a project hides nothing it did. Events from while another organization held a project are shown to that organization alone.
- Hosting transitions and release attempts have journals of their own and are not shown. Neither are events of the tenant that name no project, such as those of a Station connection, because they belong to no organization.
- An event carries its action, people, resource, project and role. Nothing else of its data leaves the trail. The reason and the version of a capability decision are in the review itself. Text that looks like a credential is redacted first, so a search cannot confirm a secret either.
- A user named by a `subject.ErasureRequested` event of the organization or one of its projects is shown as `[erased]` and cannot be searched for.

Each search reads the streams from the start, twice, so its cost grows with the history of the projects. `data-models/audit.cue` constrains the search and the records.

## Organizations and workspaces

`@hobo/control-plane/organizations` holds the organizations of one tenant, their members, their workspaces and the projects in each workspace. `openOrganizations({ store, member, newId, mayAssignProject })` acts for one signed-in person. `member` is the tenant and principal of the verified session. Never take either from a request.

| Role | Read | Rename, add and remove workspaces and projects | Change members, rename the organization |
| ---- | ---- | ---- | ---- |
| `owner` | yes | yes | yes |
| `operator` | yes | yes | no |
| `viewer` | yes | no | no |

`organizationPermits` decides each action with `evaluatePolicyPack` from `@hobo/contracts`. Every call reads the journal again, so a removed member or changed role applies to the next request. An organization that the person cannot read is `not-found`, the same as one that does not exist. The last owner cannot be removed or given a lower role.

`changeRole` changes a current member and refuses anyone else with `not-a-member`, so an outdated page cannot bring a removed person back. `hasOtherOwner` tells a page whether a member can leave the owner role.

An owner calls `invite(organization, role)` to add a person whose principal they do not know. It returns an invitation and a `code`. HoBo contacts nobody: show the code to the owner, who passes it on. The journal keeps only a digest, so the code cannot be read again. `acceptInvitation(code)` makes the signed-in person a member. A code works once, for seven days, and only for a person who can already sign in to the same tenant. It offers `operator` or `viewer`. Make a member an owner with `changeRole` once you see who joined. An invitation stops working when it is cancelled, or when the owner who made it is removed, erased or given a lower role. Every other reason to refuse a code reads `invitation-unavailable`; a current member gets `already-a-member` and the code stays valid. `pendingInvitations` lists the ones that still work.

Each change is an event on `organizations:<tenant>` with the person who made it and the time, which is the audit record of members, roles and invitations. It is appended against the sequence it was decided on. `data-models/organizations.cue` constrains the events and the records. A project belongs to at most one workspace of a tenant. `mayAssignProject` states whether the person may place that project; membership of an organization is not evidence of access to it. A workspace that still holds projects cannot be removed. Writers retry when another change lands first; `busy` means that nothing was saved.

With a sealed store from `./tenant-lifecycle`, pass `organizationPersonalData` as `personalData` so that erasing a person also covers the memberships that somebody else recorded. An erased owner no longer counts as an owner, and an erased person cannot be added again (`person-erased`). An erased person who enters an invitation code is refused too, but the code is used up and they are listed under their erased name until an owner removes it. Hand the organization to another owner before you erase its only one: nobody can administer it afterwards. Its projects can be placed elsewhere once none of its members is left.

## Organization catalogs

`@hobo/control-plane/catalogs` keeps, for each organization, which providers its projects may use and the private providers and apps it added. `openCatalogs({ store, member, registry })` acts for one signed-in person, like `openOrganizations`.

| Role | See the catalog | Propose a private entry | Decide an entry, set the rule for undecided providers |
| --- | --- | --- | --- |
| owner | yes | yes | yes |
| operator | yes | yes | no |
| viewer | yes | no | no |

| State | Effect on planning |
| --- | --- |
| `approved` | The provider can be used. |
| `deprecated` | Only a resource that is already recorded on the provider can stay on it. |
| `blocked`, `retired`, `proposed` | The provider is refused. `retired` and `proposed` apply only to private entries. |

An organization without decisions allows every shared provider. `setUnlisted(id, "blocked")` refuses the providers that have no decision.

When one provider is offered under several IDs, such as a package name and a short name, pass the same `decisionId` function to `openCatalogs` and `openCatalogAuthority`. It returns the ID that the decision is kept under. The provider is then listed once under that ID, and the decision applies to all of its IDs. A capability review stays with the exact provider ID and version. An entry is marked with `refusedInReview` when the review refuses any provider behind it.

`rule(id, provider)` tells a member what the organization's catalog says about using one provider for a new resource, with the rule that planning applies. `refused` carries the reason that planning gives. `allowed` says in `decided` whether an owner decided on that provider or it only falls under the rule for undecided ones. `unknown` means that the ID names neither an offered provider nor a usable private entry of that organization; never show it as allowed. The answer is for a project that does not use the provider yet: a project that already runs on a provider or private entry can keep it as described below.

Pass `openCatalogAuthority({ store })` as `catalogs` in `GatewayDeps` to enforce the catalogs. Without it, `deploy` does not read them. A refused provider is left out of matching. When it is the refusal that leaves a resource without a provider, the plan is rejected with `catalog.entry-not-allowed` and the reason that the owner gave.

- The catalog of the organization that holds the project decides. While no organization holds the project, a provider must be allowed by every organization of the person who plans it, or on whose behalf an agent plans it, and private entries are not available.
- A tenant without organizations is not governed. Neither is a project that no organization holds when the person who plans it belongs to none.
- A repeated `deploy` checks the catalog again instead of returning the earlier answer.
- A resource that already runs on a provider is not planned onto another one. If that provider is refused, the deployment is rejected. The running resource and its budget reservation stay as they are.

`planning(registry, scope)` and `teardown(registry, scope)` take the registry that the caller plans with. Pass `history` or `running` when the caller already holds them. Otherwise the authority reads the deployment journal. If the actor may not see that deployment, it returns the registry unchanged, so the answer reveals nothing about it.

`teardown` returns a registry without catalog refusals that keeps each resource on the provider it runs on, so it can still be removed. For a private provider, pass the deployment history or let the authority read it. Teardown checks the applied plan against previously approved manifests from the supplying organization and uses the recorded region. If several fit, it uses the one approved last, because a removal takes only the provider, port, product and region. After a failed change, teardown needs the failed attempt and the last applied one to agree on these. If the evidence is missing or disagrees, teardown returns `entry-changed` before removal.

A private entry is a provider manifest. Its ID cannot be the ID of an installed provider, approved or not. If a provider with that ID is installed later, it is refused until an owner decides on it. A project that already runs on the private entry keeps using the entry under that ID. `match.Decided` records the organization that supplied a private provider as `catalogOrganization`. An approval names the digest of the content that the owner saw, and `entry-changed` means that the content is different now. New content returns the entry to `proposed`; only an owner can replace an entry that was already decided. An approved entry makes a provider plannable. It does not install an implementation, so a deployment also needs one.

An organization can also list its own apps. Pass `"template"` as the last argument of `propose` with an app listing in the [contributed app format](../../manifest/contribution/README.md), and of `decidePrivate` to decide on it. The listing must name the repository and commit that hold the app. New content needs a higher `version`. The catalog keeps the checked listing, not the original text, so a repeated JSON key can't hide anything. Listing an app reads its text only: nothing is fetched, installed or run. An app and a provider can share an ID. Approval says that the organization allows the app. It never says that HoBo or anyone else verified it.

`data-models/catalogs.cue` defines the entry format. `#CatalogEntry` has a `kind` (`provider` or `template`), an ID, a title, a summary, the content and its digest. It is closed, so an entry cannot carry its own claim to be verified. Only `provider` entries take part in planning.

## Capability review

`@hobo/control-plane/capability-review` lets an organization decide which provider capabilities its deployments may use. `openCapabilityReviews({ store, member, organizations, builtIn, installed })` acts for one signed-in person. `member` is the tenant and principal of the verified session, `organizations` is that person's `openOrganizations`, `builtIn` names the providers that a manifest cannot replace, and `installed` reads the providers that were added to HoBo, for example `foldRegistryStream(events).serving`.

```ts
const reviews = openCapabilityReviews({ store, member, organizations, builtIn });
const { latest } = await reviews.request(organization, provider);
await reviews.approve(organization, {
	providerId: provider.id,
	version: latest.version,
	reason: "Reviewed the terms and the price",
});
```

| Role | See requests | Request | Approve, reject, withdraw |
| ---- | ---- | ---- | ---- |
| `owner` | yes | yes | yes, but never approve a version that this owner requested |
| `operator` | yes | yes | no |
| `viewer` | no | no | no |

It uses the same `provider.Registered` and `provider.Approved` events as `hobo add`, in one stream for each organization. `openCatalogAuthority` reads these decisions beside the catalog, so planning needs both to allow a provider:

| Provider | What the review decides |
| ---- | ---- |
| Added to HoBo, for example with `hobo add` or `hobo registry add` | It is refused until the organization approves exactly the registered version. |
| Built in, or known only by its ID, for example behind a Yard | Nothing, unless an owner refused a version and approved no other. |
| The organization's own catalog entry | Nothing, unless an owner refused exactly that version. |

`createEventBackedRegistry` marks each added provider with its `registeredVersion`, and that mark is what makes a review necessary. Name the default providers that HoBo records in the same stream as `builtIn`, so that they need none. The refusal names the version and, after a decision, the owner's reason. If the decisions cannot be read, planning fails. Teardown does not read them, so a running resource can still be removed. Every member sees the refusal when planning, also a viewer who cannot open the review. `openCatalogs` marks such an entry with `refusedInReview`.

An organization needs two people for an added provider: one who requests it and another owner who approves it. Approving a newer version ends the approval of the earlier one, so approve and register an update close together.

- `installed(id)` lists the added providers whose registered version is neither approved nor waiting. `requestInstalled(id, { providerId, version })` asks for a review of that version without its manifest.

- A version is the SHA-256 digest of the manifest index, the vendor terms, the currency and every capability, with its features, regions and price. An approval names one version. A changed manifest is a new version and needs its own review. If the changed version is the registered one, it is refused until then.
- Approval applies to the latest request only. A reviewer who looked at an older version gets `version-changed`.
- `reject` refuses a request or withdraws an approval. Request the same version again to reopen it. Anyone who ever requested a version cannot approve it.
- Each decision needs a reason of 1 to 500 characters. The event holds the reason, the version, the person and the time.

An approval without a version, as `hobo add` records, still covers whatever version is registered. `data-models/cloud.cue` constrains the decisions.

## Every tenant, for the operator

`@hobo/control-plane/tenant-estate` summarizes all hosted tenants for the person who runs the control plane. It checks no permission itself. Give its readings only to the operator, for example through a console page that is reserved for the operator's own tenant.

```ts
const estate = openTenantEstate({
	journal,
	store: lifecycle.store,
	keys,
	operatorTenant: "operator",
	report: (error) => log.error(error),
});
const reading = await estate.read();
```

`journal` is the raw journal, whose tenants, streams and times are readable without a key. `store` is the sealed store from `./tenant-lifecycle` that opens the events, and `keys` is its key store. Without sealing, pass the journal as both. The operator's own tenant is left out.

A reading has one of three states. `current` was started at most `deadlineMs` (10 seconds) before this call. `stale` is the last successful reading, with its time in `observedAtMs`, because a store failed or took too long. `unavailable` means that there has been no successful reading yet. A store that stays silent for three deadlines counts as failed, and the next call tries again.

| Condition of a deployment | Recorded facts |
| ---- | ---- |
| `as-planned` | Deployed, and every planned resource is provisioned. This is what the journal says, not a health check. |
| `changing` | A change is under way. |
| `stalled` | A change is under way, but nothing was recorded for an hour. |
| `needs-attention` | Rejected, failed, waiting for a person, or different from its plan. |
| `ended` | Rolled back, or without a plan and with every resource destroyed. |
| `unknown` | The records cannot be read, or they hold no plan to compare with. That includes each Set that HoBo CD realizes, because only the HoBo CD ledger knows which Set is in force. |

Each application release is listed as a deployment of its own, with its generation in `release`. A deployment that is only held or claimed is not listed, because its resources are recorded under the Sets that realize it.

A deployment or an organization journal whose content cannot be opened or understood is `unreadable`. It does not affect the other tenants and is read again on the next call. If the journal or the key store does not answer either, the whole reading fails instead. If a failed scan would hide a tenant known only from closures or erasures, the previous reading is stale. An empty journal with no prior reading is unavailable until the scan succeeds. When closures and erasures cannot be read, every tenant has the state `unknown`. Its `deployments` and `totals` are then `unreadable`, not empty, until a complete scan succeeds. A tenant erasure immediately clears those details from cached readings, even if the scan later stalls. `report` receives the errors.

Readings hold deployment IDs and counts, and never names of people, organizations or resources. The first call reads the whole journal. Later calls read only what is new, and start over when the journal was restored from a backup. Records of an erased tenant are dropped.

`test/tenant-estate.test.ts` exercises these states.

## Projects

`@hobo/control-plane/projects` keeps the name, description, deletion protection, archive state and deletion of each project in a workspace. A project's ID is its deployment ID. `openProjectHost({ store, newId, deployments, report }).as(member)` acts for one signed-in person, under the organization roles above.

| Role | Read | Create, change settings, archive, restore | Delete |
| ---- | ---- | ---- | ---- |
| `owner` | yes | yes | yes |
| `operator` | yes | yes | no |
| `viewer` | yes | no | no |

A project that somebody only placed in a workspace has its ID as its name until it is renamed. Archiving does not stop a deployment. An archived project must be restored before its settings change, and it can be deleted.

`remove` records the request, returns, and runs the teardown that the host supplies through `deployments`. The person must also hold the deployment. `deletion.status` then says where it stands:

| Status | Meaning |
| ---- | ---- |
| `pending` | This host is running the teardown. Other changes are refused with `deletion-running`. |
| `interrupted` | The request is recorded, but this host is not running it, for example after a restart. Calling `remove` again continues it, and other changes are allowed. Only one host should serve a store: a second host shows another host's running deletion as `interrupted`. |
| `failed` | The teardown stopped. `reason`, `remaining` and `missingEvidence` say why. The project stays in its workspace, and `remove` starts another attempt. |
| `deleted` | No resource is recorded any more, and the project has left its workspace. The account that held the deployment can use the ID again. |

A teardown counts as finished only when the deployment journal records no remaining resource. A project without a recorded deployment finishes without one. A deployment recorded for another tenant is treated as absent, and nothing says that it exists. When a project leaves its workspace while a deletion is unfinished, its resources are not touched, and the deletion fails and stays visible with that reason. Each retry of the workspace removal rechecks the pending deletion and protection so a replacement project can keep the same ID and workspace. Wait for `idle()` before closing the store.

`projectInventory` reads the resources that a deployment still records and whether each holds data. `recordedTeardownPlan`, from the package root, returns the plan for a teardown that does not have the project's Bindle. It covers every resource that is not recorded as destroyed, in the specification that was provisioned, including those a later plan dropped. While a teardown is unfinished it returns the plan that teardown started with. It returns `undefined` when that plan cannot be matched, an unfinished prune is in the way, or a remaining resource has no recorded plan, such as an imported one. Then run `hobo up` or `hobo down` in the project first.

Changes are events on `projects:<tenant>`, constrained by `data-models/projects.cue`. The events name the person who acted only in the envelope, so they need no `personalData` entry.

## Ordering

Deployment epochs and recovery claims compare event sequences as sequences, and placement review sorts text by UTF-16 code units. Catalog prices are a total order: priced amounts by value, with every unpriced or unparseable cost tied after them.

## SMT verification

The `model/check-placement-review.mts` proof uses [measured SMT dispatch](../../../../tools/model-check/README.md#standalone-smt-lib). Run `bash tools/model-check/install-native.sh` from the repository root to enable pinned native solvers on Linux x64. Keep Z3 installed for new or changed obligations and for machines without those binaries.

The package `typecheck` covers the checks under `model/`.
