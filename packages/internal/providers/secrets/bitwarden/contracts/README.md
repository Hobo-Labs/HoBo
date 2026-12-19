# `@hobo/secrets-bitwarden` contracts

The Bitwarden SDK boundary: the adapter (consumer) and the SDK's client
(provider). Executable PACT: [`pacts/bitwarden-sdk.pact.json`](./pacts/bitwarden-sdk.pact.json).
Inventory: [`pact-inventory.md`](./pact-inventory.md).

```sh
pnpm --filter @hobo/secrets-bitwarden test:contract:consumer
```

The port's unit tests (`../test/secrets-port.test.ts`) replay the same pact
through `pactBackedTransport`.
