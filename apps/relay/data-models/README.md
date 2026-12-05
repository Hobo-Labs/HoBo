# Vercel queue contracts

`queue.proto` records verified deliveries, lease steps and repair requests.
`queue.cue` validates these messages, including metadata supplied by the scheduler.
The `null` input used for an explicitly authenticated manual tick is a local
command, not a Vercel queue message.

`turbo_ci.proto` owns the ephemeral local Turbo CI plan. Its independent CUE
constraints and valid/invalid examples live under `turbo-ci/` to keep the queue
fixture corpus separate. See the [local runner gates](../README.md#local-runner-gates)
for the TypeScript, codegen, CLI PACT and explicit CUE fixture checks.
