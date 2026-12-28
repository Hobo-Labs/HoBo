# Hosted runner catalog

Jog can run public repositories when their runner group allows it. Enable public
access in Jog and opt in only the corresponding repository in HoBo. For a local
route check, include `jog` in that repository’s `publicOptIn` facts. A public
repository with no opt-in stays ineligible. A pull request from another fork
remains ineligible even with an opt-in.

Calculate how many minutes a provider's allowance covers for a particular runner size, apply its runner labels to an order, or pass its offer contracts to HoBo CI.

```ts
import { providerFreeRunnerMinutes } from "@hobo/ci-runner-catalog/provider-allocation";
import { runnerLabelForSize } from "@hobo/ci-runner-catalog/runner-order";

const label = runnerLabelForSize("depot", 8, 1);
if (label) {
  const minutes = providerFreeRunnerMinutes({
    provider: "depot",
    runsOn: label,
    remainingBaseMinutes: 120,
  });
  console.log(label, minutes); // depot-ubuntu-24.04-8 30
}
```

The root and `runner-order` entry points work in the browser. The `runner-order-catalog` entry point also supplies server-side spend and provider health readers. `provider-contracts` exports the registered `githubCiProviders` map and `runner-financial-catalog` exports dated prices and billing models. Use the `@hobo` scope inside this workspace.

Every price here was read from its cited page on 26 December 2026, Daytona's on 27 December, and expires on 26 March 2027. Daytona's pricing page opens on its cheaper preemptible rates, so its on-demand rates are checked against the Markdown copy at `https://www.daytona.com/pricing.md`, which prints both. To renew them, open every page in `evidence.source` and `capabilities.source`, plus any other vendor page a note relies on. Correct what changed, move `OBSERVED_AT` and `VALID_UNTIL`, drop Daytona's own `observedAt`, and update the matching records in `scripts/ci/data-models/provider_evidence.cue` in the same pull request. Models that quote the same charge rank in catalog order, so Freestyle and Cloudflare Sandbox, which HoBo cannot start yet, follow the hosted runners with included minutes.

The tests here also run `@hobo/ci-core`'s policy parsing, routing, runner-order walk, runner routing and usage report with this catalog's provider contracts, labels and prices, importing ci-core by package name. `scripts/runner-routing-docs.ts` regenerates the generated sections of the site's runner routing pages from this catalog (`node --import ./scripts/lib/ts-loader.mts packages/internal/providers/ci/runner-catalog/scripts/runner-routing-docs.ts`, or `--check` to list stale pages); `test/runner-routing-docs.test.ts` fails when a page is stale. `test/agent37-policy.oracle.test.ts` is a `@tanstack/oracles` law over the Agent37 pool contract, type-checked by `tsconfig.check.json` and linted by `pnpm run lint:oracles`.
