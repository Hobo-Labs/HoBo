# CI Station contracts

The station exports a runner order for the GitHub Actions integration.
[Platform tests](../test/platform.test.ts) parse the committed project with
the consumer and exercise each hosted adapter. [Configuration tests](../test/configure.test.ts)
cover the separate bridge export for provisioned accounts.

The [message test](../test/contracts/defaults.pact.test.ts) generates a Pact V4
message from independent consumer examples. It exercises both GitHub Actions
parsers and verifies the Station exports through Pact's message provider.
Run `pnpm --filter @hobo/ci-platform-next test` with loopback access. Each run
removes its temporary contract, including on failure.
