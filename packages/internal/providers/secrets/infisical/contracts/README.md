# `@hobo/secrets-infisical` contracts

The Infisical HTTP boundary: the adapter (consumer) and Infisical's API
(provider): OIDC Auth and Universal Auth login, and the v4 secrets endpoints.

Executable PACTs: [`pacts/infisical-api.pact.json`](./pacts/infisical-api.pact.json),
[`pacts/infisical-admin.pact.json`](./pacts/infisical-admin.pact.json),
[`pacts/infisical-agent-vault.pact.json`](./pacts/infisical-agent-vault.pact.json)
and [`pacts/infisical-plan.pact.json`](./pacts/infisical-plan.pact.json).
Inventory: [`pact-inventory.md`](./pact-inventory.md).

```sh
pnpm --filter @hobo/secrets-infisical test:contract:consumer
pnpm --filter @hobo/secrets-infisical test:contract:provider
```
