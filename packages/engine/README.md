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
