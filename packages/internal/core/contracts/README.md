# @hobo/contracts

The Contract IR + `can-deploy` compatibility engine + the composed **Gatekeeper**
for HoBo's contract and policy planes (S2-07).

The Gatekeeper sits in front of every deploy and composes four gates into one
explainable, machine-readable decision — the can-deploy contract check, the
`@hobo/policy` policy decision (imported and **run**, never reinvented), an
obligation check, and a cost/quota check. Every evaluation records a
`policy.Decided` fact even when it allows.

**Effects + resiliency (ADR-0136):** optional `effects: EffectSpec` (Verse-inspired
purity lattice + domain I/O) and `resilience: ResilienceProfile` (secondary
visibility layer; deterministic retry; never retries `policy.Decided` / terminal).
Export via `toEffectManifest` / `formatContractDescribe`; harness integration in
`@hobo/testing-contract-harness`.

```ts
import {
  createBoundaryContract,
  checkCompatibility,
  evaluateGatekeeper,
  pureEffects,
  createResilienceProfile,
  formatContractDescribe,
  toEffectManifest,
} from "@hobo/contracts";

// Contract IR: is api@v3 compatible with what worker@v2 expects?
const prev = createBoundaryContract({ version: "1.2.0" });
const next = createBoundaryContract({
  version: "3.0.0",
  requiredLayout: { format: "json-schema", requiredFields: ["id"], providedFields: ["id"] },
});
checkCompatibility(prev, next); // -> { kind: "breaking", reasons: [...] }

// Gatekeeper: contract + policy + obligations + cost/quota -> one decision.
const decision = evaluateGatekeeper({
  request: {
    subject: { kind: "agent", id: "agent:deployer" },
    action: "hobo:delta:promote",
    resource: { kind: "deployment", id: "deployment:checkout-prod" },
    phase: "apply",
    context: { target: "prod" },
  },
  deployedState: { contracts: [prev] },
  candidate: { plan: { objective: "min-cost", resources: [] }, contracts: [next] },
  costQuota: { quota: "deployments/day", used: 7, limit: 20 },
});
// decision.decision === "deny", decision.reasons[0].code === "required-field-removed"
// decision.policyDecided.type === "policy.Decided"  (recorded even on allow)
```

Every decision `evaluatePolicyPack` returns, and its `policy.Decided` event,
names the pack that decided in `evidence.pack: { id, version }`.

## Precomputed gate verdicts

`evaluateGatekeeper` also accepts four optional verdicts. The caller computes
each one and passes in the result, so this package imports neither
`@hobo/bindles`, `@hobo/identity-core` nor any geography code.

| Input | Computed by |
| --- | --- |
| `secretlessConfig` | `evaluateSecretlessConfigGate` in `@hobo/bindles` |
| `bindingDelivery` | `evaluateBindingDeliveryGate` in `@hobo/bindles` |
| `canMigrate` | `evaluateCanMigrate` in `@hobo/identity-core` |
| `residency` | `evaluateResidency` in `@hobo/core`, with the residency pack in `@hobo/policy` |

Each verdict has the form `{ ok, reasons }`. The result of `evaluateResidency` has
no `reasons`, so the caller must convert it first, as the deploy gate in
`@hobo/cd-core` does.

A verdict with `ok: false` denies the deploy, as a broken contract does. An
omitted verdict never blocks: the Gatekeeper does not report that the check was
skipped, so a caller that needs the check must supply it.

## Resilience guarantees

- **Never retried:** a policy denial, a terminal failure and a cancellation.
  Retrying a denial would be an attempt to bypass authorization, and retrying a
  cancellation would restart work the caller stopped. A profile cannot opt out:
  `parseResilienceProfile` adds back any of the three that `neverRetry` omits.
- **Failures are recognised by `failureClass`, `code` or `name`,** because a
  transport or driver may keep only one of them. `failureClass` and `code` are
  read only from plain objects. A thrown `Error` is matched by `name` alone, so
  an `Error` that only carries `code: "policy-denied"` counts as terminal.
- **Unclassified errors are terminal.** They may be a bug or a poison message,
  so they are not retried. `deadline` failures are retried like `transient`
  ones, and `neverRetry` does not accept either class.
- **Delays are deterministic.** `computeDelay` depends only on the retry
  strategy and the attempt number. Adding randomness or a clock would stop a
  replay from reproducing the schedule in the recorded facts.
- **Facts record trouble only.** A first-attempt success emits none. The
  terminal fact carries the last failure's own reason.
- **`inspectResilienceFromFacts` reads facts and never runs the operation,** so
  a replay repeats no side effects. When a stream holds several terminal facts,
  it reports the first, which is the one that ended the operation.
- **Attempt numbers start at 1 and are contiguous,** so an operation can derive
  an idempotency key from them.

## Obligation deadlines

`obligationStanding(obligation, nowMs)` returns `satisfied`, `pending` or
`overdue`. An obligation is overdue from the instant of its `deadline`. One
without a deadline stays pending. A deadline that is not a readable date counts
as overdue, so a caller that escalates on `overdue` never waits for ever. The
caller supplies the clock. `evaluateGatekeeper` still asks for approval on
every unsatisfied obligation, whatever its deadline.

Composes [`@hobo/policy`](../policy) and reuses the port vocabulary from
[`@hobo/core`](../kernel); the `DeploymentPlan` a deploy gates over is mirrored
structurally so this package stays inward of `@hobo/control-plane`.

`createBoundaryContract` takes a wire-shaped `requiredShape` only when the
input carries it as an own property, so an inherited member never becomes the
contract layout.
