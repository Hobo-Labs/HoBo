# @hobo/economics-calculator

The calculator compares one workload across provider offers. Use decimal strings for quantities, balances and cash. The comparison pact contains a synthetic example with a graduated token tariff and a two-purchase credit promotion.

The commercial primitives are meters, rate bands, ordered adjustments, grants and bundles. Every noncash settlement names an asset. Bundle schedules issue one or more assets based on the number already purchased. Dated grants are active at the start and inactive at expiry.

## Compare an application

Import `compareProviders` from `@hobo/economics-calculator` in an ESM browser build. No server, fetch, system clock or Node polyfills are needed. Use `parseComparisonRequest` for JSON. See [the executable request and response](contracts/pacts/compare.pact.json) for a complete input. All rates in the examples are fictitious.

```ts
import { compareProviders } from "@hobo/economics-calculator";


const rows = compareProviders({
  at: 1800000000, budget: "10",
  usage: [
    {dimension: "prompt", unit: "token", quantity: "800000"},
    {dimension: "cache-read", unit: "token", quantity: "200000"},
    {dimension: "completion", unit: "token", quantity: "50000"},
  ],
  offers: [
    {id: "standard", currency: "USD", fixed: "0", rates: [
      rate("prompt", "2"), rate("cache-read", "0.2"), rate("completion", "8"),
    ]},
    {id: "subscription", currency: "USD", fixed: "1", rates: [
      rate("prompt", "1"), rate("cache-read", "0"), rate("completion", "4"),
    ]},
  ],
});

function rate(dimension: string, price: string) {
  return {
    dimension, unit: "token", per: "1000000", baseline: "0",
    mode: "graduated" as const, settlement: "cash",
    bands: [{from: "0", price, flat: "0"}] as [{from: string, price: string, flat: string}],
  };
}
```

The subscription costs USD 2 and standard costs USD 2.04. A UI can render the sorted rows, line items, purchases and balances. Check each status and `withinBudget` before presenting recommendations. An incomplete comparison cannot certify the cheapest provider. An estimate never purchases an offer, reserves funds or authorizes a deployment.

Use one dimension per disjoint measured quantity and one common currency and horizon. Aggregate multiple application resources before quoting shared meters. Use separate snapshots for separate billing periods. Supply already rounded event quantities for per-event billing. For each meter the cost is the difference between the bill with the workload and the baseline bill. A volume threshold can reduce a prior charge. Use an explicit fixed fee for already applicable standing charges.

- Graduated bands charge their covered units and one flat amount per entered band. Volume uses the band containing the total. Package rounds up to whole packages. The rate basis `per` is the quantity covered by the price. Nonterminating decimal unit prices reject.
- Apply adjustments in order. Each active step multiplies by a factor, subtracts a deduction and clamps to the supplied limits. A condition tests a workload dimension against an inclusive threshold. Rate adjustments apply to incremental line amounts. Offer adjustments apply to total cash after funding. Minimum spend and promotional caps use the same rule.
- Settlement is `cash` or an asset identifier scoped to the offer. A balance is a dated grant. A reserve is a requested closing balance. Use Unix seconds with inclusive starts and exclusive expiry. Supply the current period's balances and purchase counters. Expired and future grants cannot fund current usage.
- Bundles cost cash. The last stage whose `after` threshold has been reached before each purchase sets the basis-point discount and rewards. The limit includes past purchases. A welcome bonus, every-sixth reward, limited sale or simultaneous issue of several assets uses the same schedule. Expand recurring milestones over the finite purchase horizon.
- Each bundle is processed once. The dynamic program compares every purchase prefix up to coverage or the purchase limit. Identical residual needs retain the cheapest prefix because future bundles are independent. Equal-cost paths keep the first generated. The work guard returns `incomplete` after 100,000 transition and reward entries. No partial candidate is reported. Unfundable needs, missing meters and unsupported credit refunds are explicit results.

## Commercial references

| Published terms | Representation |
| --- | --- |
| [Claude](https://platform.claude.com/docs/en/about-claude/pricing) | Separate cache reads, writes and outputs. Compose batch and residency factors. Provide the request context length as a condition meter. |
| [AWS Lambda](https://aws.amazon.com/lambda/pricing/) and [Cloudflare Workers](https://developers.cloudflare.com/workers/platform/pricing/) | Distinct requests and compute time, zero-priced bands, a fixed plan fee and package rounding. |
| [Stripe](https://docs.stripe.com/subscriptions/pricing-models/tiered-pricing) and [Google Cloud](https://docs.cloud.google.com/docs/cuds) | Graduated versus volume thresholds, minimum charges and bounded eligible spending. |
| [HoYoverse](https://genshin.hoyoverse.com/en/news/detail/113023) and [Supercell](https://support.supercell.com/supercell-store/en/articles/bonus-tracks-stamp-cards.html) | Per-bundle counters, staged bonuses, rewards, and externally reset season snapshots. |
| [PlayFab](https://learn.microsoft.com/en-us/xbox/playfab/economy-monetization/economy-v2/catalog/bundles) | One price can grant several named assets. |
| [Higgsfield credits](https://higgsfield.ai/creator-hub/help-center/credits/top-up-credits-expire) and [auto-refill](https://higgsfield.ai/creator-hub/help-center/credits/how-does-auto-refill-work) | Separate dated subscription and purchased balances. Use one enabled refill bundle and a reserve for threshold funding at a checkpoint. A single snapshot cannot forecast a sequence of triggers or future cancellations. |

## Verification boundary

Run `pnpm build && pnpm verify` with Z3 4.15.4 on PATH. The package owns the search, decimal, rounding, allocation, rate, settlement, window, grant and funding models. Every proof checks satisfiable premises and an unsatisfiable counterexample query. Negative controls must admit counterexamples. The compiled-code comparisons exhaust bounded domains. The proofs assume exact arithmetic, validated inputs, fixed snapshots, deterministic option order and independent bundle counters. They do not prove the JavaScript runtime, floating-point serialization, provider evidence, or that inputs include every charge.

The same package supplies engine settlement, commitment and credit drawdown, pro-rata acquisition basis, signed deltas, package and band arithmetic, and explicit unit conversions. `token`, `kTok` and `MTok` use decimal multiples. Unknown conversions remain unpriced. Adjustment thresholds use the workload's declared units.

## Time and uncertainty

The financial model uses fixed observations and bounded choices. The Z3 obligations in
`model/` check nearest-rank metering and window edges, earliest-expiry inventory
conservation, discounted invoices and exposure, worst-tail mass allocation, and the
difference between choosing before and after observing an outcome. Each model has
a negative control. The two-outcome inequalities justify pairwise choices and tail
allocation. They do not establish the accuracy of a market forecast.
