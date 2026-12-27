# Vercel queue contracts

`queue.proto` records verified deliveries, lease steps, plan usage and repair
requests.
`queue.cue` validates these messages, including metadata supplied by the scheduler.
The `null` input used for an explicitly authenticated manual tick is a local
command, not a Vercel queue message.

`provider_spend.proto` is what a provider's usage API last reported for a payer:
the month's spend in USD micros, the instant its charges reach and the time of
the read. `provider-spend/provider_spend.cue` constrains it.

`cache_offers.proto` is the document in `HOBO_CI_CACHE_OFFERS_JSON`, constrained by
`cache-offers/cache_offers.cue`. An offer replaces its backend's default offer
completely. Fees, caps and allowances are for one month, and money is in
micro-dollars. An unset `fixed_monthly_fee_micros` or `included` means unknown, and
the budget decision takes a backend with an unknown only as a failover target.
An unset `cap_micros` means zero, so a backend with any projected cost is over its cap.
`metered_micros_per_unit` can be a fraction and is set exactly when `beyond` is
`metered`. `observed_at` is the day somebody read the source.
`switch_back_below_percent` must be lower than `switch_at_percent`, or the fleet
moves back and forth.

`worker_health.proto` is the last success and failure of the `repair` tick or of one
scanner (`repair-deliveries`, `repair-queued`), in epoch milliseconds. Zero means
none. The relay's cache keeps it for a day, and a missing record reads as
`starting`.

`turbo_ci.proto` owns the ephemeral local Turbo CI plan. Its independent CUE
constraints and valid/invalid examples live under `turbo-ci/` to keep the queue
fixture corpus separate. See the [local runner gates](../README.md#local-runner-gates)
for the TypeScript, codegen, CLI PACT and explicit CUE fixture checks.
