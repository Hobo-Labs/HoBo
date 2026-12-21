# CI Station contracts

The station exports a runner order for the GitHub Actions integration.
[Platform tests](../test/platform.test.ts) parse the committed project with
the consumer and exercise each hosted adapter. [Configuration tests](../test/configure.test.ts)
cover the separate bridge export for provisioned accounts.

The [message contract](defaults.pact.json) pins the default export consumed by
the project parser. The platform test compares both fields before parsing.
