# `@hobo/secrets-infisical` contracts

The Infisical HTTP boundary: the adapter (consumer) and Infisical's API
(provider): OIDC Auth and Universal Auth login, and the v4 secrets endpoints.

Executable PACTs: [`pacts/infisical-api.pact.json`](./pacts/infisical-api.pact.json),
[`pacts/infisical-admin.pact.json`](./pacts/infisical-admin.pact.json),
[`pacts/infisical-agent-vault.pact.json`](./pacts/infisical-agent-vault.pact.json)
and [`pacts/infisical-plan.pact.json`](./pacts/infisical-plan.pact.json).
Inventory: [`pact-inventory.md`](./pact-inventory.md).

The admin and plan pacts are hand-authored from Infisical's OpenAPI document
(the plan route from Infisical's source, which the document omits); each
response body carries the fields the document requires. No provider has
verified them. `test/admin.test.ts` replays the admin pact's membership pages
through `pactBackedTransport` and requires every request to match a recorded
interaction; only a membership list that never ends, which the documented
`totalCount` excludes, is served by hand.

```sh
pnpm --filter @hobo/secrets-infisical test:contract:consumer
```

Infisical's OpenAPI document, cut down to the operations these pacts use, is
pinned in [`openapi/infisical.openapi.json`](./openapi/infisical.openapi.json);
`test/openapi-conformance.test.ts` holds every pact interaction to it.
