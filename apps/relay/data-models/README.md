# Vercel queue contracts

`queue.proto` records verified deliveries, lease steps, plan usage and repair
requests.
`queue.cue` validates these messages, including metadata supplied by the scheduler.
The `null` input used for an explicitly authenticated manual tick is a local
command, not a Vercel queue message.

`provider_spend.proto` is what a provider's usage API last reported for a payer:
the month's spend in USD micros, the instant its charges reach and the time of
the read. `provider-spend/provider_spend.cue` constrains it.

`turbo_ci.proto` owns the ephemeral local Turbo CI plan. Its independent CUE
constraints and valid/invalid examples live under `turbo-ci/` to keep the queue
fixture corpus separate. See the [local runner gates](../README.md#local-runner-gates)
for the TypeScript, codegen, CLI PACT and explicit CUE fixture checks.
