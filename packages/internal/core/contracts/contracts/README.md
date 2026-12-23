# @hobo/contracts — contract evidence

Executable PACT boundaries for the Contract IR + can-deploy engine + the composed
Gatekeeper:

| Pact | Boundary | Evidence |
| --- | --- | --- |
| [`gatekeeper-policy-engine`](./pacts/gatekeeper-policy-engine.pact.json) | The Gatekeeper sends a decision request to the built-in policy engine. | Provider replay: `evaluatePolicyPack` receives the recorded request and must return the whole recorded decision, input hash included. |
| [`gatekeeper-contract-engine`](./pacts/gatekeeper-contract-engine.pact.json) | The Gatekeeper asks the contract engine for a `can-deploy` verdict. | `evaluateCanDeploy` matches the recorded verdict and summary for a compatible candidate. |
| [`gatekeeper-obligation-engine`](./pacts/gatekeeper-obligation-engine.pact.json) | The gate is not blocked once obligations are satisfied. | `evaluateGatekeeper` runs with a satisfied obligation. The recorded body holds placeholders. |
| [`gatekeeper-cost-quota`](./pacts/gatekeeper-cost-quota.pact.json) | The deployment quota is checked before a production promotion. | `evaluateGatekeeper` runs with the recorded quota name. The recorded numbers are placeholders. |
| [`policy-engine-audit-log`](./pacts/policy-engine-audit-log.pact.json) | Every decision appends a `policy.Decided` fact. | `evaluatePolicyPack` emits the recorded event type. No audit log answers. |
| [`contract-engine-deployed-state`](./pacts/contract-engine-deployed-state.pact.json) | The contract engine reads the contracts running in the target, in `observed` mode. | [`consumer/deployed-state-boundary.test.ts`](./consumer/deployed-state-boundary.test.ts) parses each recorded contract, hash included, and runs `evaluateCanDeploy` against it: a `promoted` contract passes only when it keeps every observed field and does not regress the major version. No deployed-state projection answers this request yet. |

[`consumer/gatekeeper-boundaries.test.ts`](./consumer/gatekeeper-boundaries.test.ts)
runs the other checks against the engines in this package. To run both files:

```sh
pnpm --filter @hobo/contracts test:contract:consumer
```
