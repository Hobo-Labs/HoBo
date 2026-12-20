# `@hobo/secrets-1password` contracts

The 1Password SDK boundary: the adapter (consumer) and the SDK's client
(provider). Executable PACT: [`pacts/1password-sdk.pact.json`](./pacts/1password-sdk.pact.json).
Inventory: [`pact-inventory.md`](./pact-inventory.md).

```sh
pnpm --filter @hobo/secrets-1password test:contract:consumer
```

The port's unit tests (`../test/secrets-port.test.ts`) replay the same pact
through `pactBackedTransport`.
