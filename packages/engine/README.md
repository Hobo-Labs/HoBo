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
