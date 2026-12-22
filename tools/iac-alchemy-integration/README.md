# `@hobo/iac-alchemy-integration`

A private, test-only workspace that exercises `@hobo/iac-alchemy` together
with the packages it may not depend on: Bindles from `@hobo/bindles`, pricing
from `@hobo/economics-pricing`, budget admission from `@hobo/economics-broker`
and route ranking from `@hobo/economics-dispatcher`. Every package is imported
by its public name, so turbo and impact selection see each edge. It publishes
nothing. Yard packages take it as a dev dependency for its test helpers.

## Contents

- `src/contract.ts` exports `contract`, the single interaction from
  `contracts/boundary.pact.json` (consumer `@hobo/iac-alchemy-integration`,
  provider `@hobo/iac-alchemy`): apply is denied for an unavailable pricing
  model before a budget reservation is created.
  `test/budget-integration.test.ts` replays it.
- `data-models/pricing_denial.{proto,cue}`: the pricing denial record.
- `test/budget-integration.test.ts`: external Alchemy pricing ranked by the
  dispatcher and admitted, held or denied by the broker's budget authority.
- `test/financial-routing.typecheck.ts`: type-level proof that the provider,
  dispatcher and broker financial expectations are assignable to each other.
- `test/financial-modes.test.ts`: priced and unpriced admission modes of the
  Alchemy provider against broker quotes and reservations.
- `test/binding-financial-inventory.test.ts`: financial coverage of plan
  bindings against target pricing.
- `test/bindle-topic-provider-neutral.test.ts`,
  `test/existing-connection.test.ts` and `test/hosted-primitive.test.ts`:
  Bindles mapped to Alchemy topics, existing external connections and hosted
  primitives through the test providers.
- `src/testing/yard-plan.ts`, exported as `./testing/yard-plan`: previews a
  Yard's mapped resources and asserts their pricing coverage.
- `test/alchemy-home.setup.ts`: Vitest global setup that gives the run its own
  `ALCHEMY_HOME`.
- `vitest.config.ts` merges the repository `vitest.config.ts` with one worker
  and the Alchemy dependencies inlined, so a change to the root config selects
  this workspace's whole suite.

## Scripts

- `pnpm --filter @hobo/iac-alchemy-integration test`: builds dependencies and
  type-checks the workspace (`pretest`), then runs `vitest run`.
- `pnpm --filter @hobo/iac-alchemy-integration typecheck`: `tsrs --noEmit`.
- `pnpm --filter @hobo/iac-alchemy-integration lint`: Biome lint of this
  workspace.

## Related

- [`@hobo/iac-alchemy`](../../packages/internal/providers/iac/alchemy/README.md)
- [`@hobo/bindles`](../../packages/internal/core/bindles)
- [`@hobo/economics-broker`](../../packages/internal/economics/broker)
- [`@hobo/economics-dispatcher`](../../packages/internal/economics/dispatcher)
- [`@hobo/economics-pricing`](../../packages/internal/economics/pricing)
