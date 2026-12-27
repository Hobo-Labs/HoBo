# @hobo/economics-billing

Bills the tenants of the hosted product. It keeps their plans, usage, plan
limits, invoices and charges in PostgreSQL. `createPostgresTenantBilling`
returns one `TenantBilling` that is a `MeteringSink` and a `PlanAdmission` from
`@hobo/core`, so every usage producer and admission check shares its ledger.

The package holds no prices. The operator publishes every plan and cost rate.
Records are defined in [`data-models/billing.cue`](./data-models/billing.cue).

## Usage

`emit` stores each `usageKey` once per tenant. Repeating a key is harmless, and
the first quantity stays. Reusing it for another event type, unit or resource
throws `usage-conflict`. Usage belongs to the UTC calendar month of its
timestamp. `readUsage` sums a month and can group it by one attribution
dimension: workspace, project, environment, Camp, Bindle, run, agent or team.

`BILLABLE_USAGE` names the event type and unit for deployments, compute seconds,
storage GB-months and egress GB. A plan can meter any other usage event too.

## Plans

`publishPlan` stores a plan revision, which can then never change. A plan has a
currency, base fee, discount, platform fee and one meter for each event type and
unit. A meter has a customer-facing category, an included quantity, a unit price
in minor currency units (decimals allowed) and an optional limit.

`subscribe` starts a plan at a month. A tenant that already has a plan changes or
ends it from a month that has not started, so one plan prices each month. The
one exception is a revision that only adds meters, which can apply to any month.
Ending a subscription also drops later scheduled changes. A tenant is billed in
one currency.

## Limits

`admit` checks projected usage against the limits of the tenant's plan and
reserves it under the tenant's row lock, so racing work cannot pass a limit
together. Usage events that carry the same `admissionKey` draw the reservation
down. `release` frees what is left. A tenant with no plan is denied, and so is
usage the plan does not meter. An allowed decision says whether the reservation
was `created` or was `existing`, so a replay does not release work that is still
running. Repeating a held request is always allowed, even at the limit. A released key can be admitted again until usage was metered against it.

A reservation counts only in the month it was admitted. Work that runs into the
next month is still metered there, but no longer reserved. `listHeldAdmissions`
shows what is still reserved, so an operator can release the keys of work that
crashed. Limits on resources a
tenant holds, such as databases or stored bytes, are tenant quotas in
`@hobo/economics-broker`.

## Invoices

`closePeriod` turns a finished month into one immutable invoice. Closing it
again returns the same invoice. Months close in order. Usage that arrives after
its month closed is added to the next invoice, priced by the plan of the month
it happened in, and its line keeps that month in `occurrencePeriod`.

- Usage without a plan meter refuses the close with `unpriced-usage`. Publish a
  revision that adds the meter and subscribe the tenant to it from that month. A
  unit price of `0` gives the usage away.
- Usage from a month in which the tenant had no plan is kept but not invoiced.
- Each usage line is rounded once, half up, to the minor unit. The discount
  applies to the base fee and usage, and the platform fee to what remains.
- Lines carry a category, quantity, unit, month and amount. They never carry
  resource names or attribution.

`chargeInvoice` stores the charge before it calls the `BillingProvider`. If the
reply is lost, call it again: the provider must treat `invoiceId` as its
idempotency key and return the existing charge. Repeating the call also
refreshes a pending charge. A zero invoice is `skipped`, and a paid one is never
sent again.

A close updates each of the month's usage rows in one transaction and holds the
tenant's admission lock while it runs. In a local test 500,000 rows took about
five seconds. Raise `statementTimeoutMs` and `transactionTimeoutMs`, up to 60
seconds, for larger tenants.

## Provider costs

`expectProviderCosts` multiplies a month's usage by an operator's cost book and
returns the expected cost of each provider resource. Pass `estimated` to
`reconcileCost` in `@hobo/control-plane` with the charges from the provider's
bill. `uncosted` lists usage the cost book does not cover.

## Tests

The store tests need a disposable PostgreSQL 16 or later in
`HOBO_TEST_POSTGRES_URL`. The `data-live` CI lane runs them. The invoice pact
in `contracts/` runs without one. Plans and prices in the tests are fixtures.

The package `typecheck` covers the TypeScript files under `test/` and `contracts/`.
