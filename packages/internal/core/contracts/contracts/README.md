# @hobo/contracts — contract evidence

Executable PACT boundaries for the Contract IR + can-deploy engine + the composed
Gatekeeper:

- `pacts/gatekeeper-contract-engine.json` — the Gatekeeper asks the contract
  engine for a `can-deploy` verdict before deciding.
- `pacts/gatekeeper-policy-engine.json` — the Gatekeeper runs the built-in
  policy engine and receives an effect + evidence + obligations.
- `pacts/gatekeeper-obligation-engine.json` — obligations are started/replayed
  and the gate is not blocked once satisfied.
- `pacts/gatekeeper-cost-quota.json` — the deployment quota is checked before a
  prod promotion.
- `pacts/contract-engine-deployed-state.pact.json` — the contract engine reads the
  contracts running in the target, in `observed` mode.
  `consumer/deployed-state-boundary.test.ts` parses each recorded contract, hash
  included, and runs `evaluateCanDeploy` against it: a `promoted` contract passes
  only when it keeps every observed field and does not regress the major version.
  No deployed-state projection answers this request yet.
- `pacts/policy-engine-audit-log.json` — every decision appends a
  `policy.Decided` fact to the audit log.

`consumer/gatekeeper-boundaries.test.ts` drives the **real** `@hobo/contracts`
engines (`evaluateCanDeploy`, `evaluatePolicyPack`, `evaluateGatekeeper`) against
each recorded interaction, asserting the package satisfies its consumer
contracts.
