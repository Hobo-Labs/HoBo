# @hobo/secrets-infisical PACT inventory

The boundary is Infisical's HTTP API: OIDC and Universal Auth login, revoking
an access token the adapter obtained, and the v4 secrets endpoints. The pact records the requests the adapter makes, exactly
(query order included), and the answers it must handle: success, a refused
login, 403, 404, 429 with `Retry-After` and 503.

| Boundary | Consumer | Provider | Protocol | Pact file/test | Provider verification | Mock used | Status |
|----------|----------|----------|----------|----------------|----------------------|-----------|--------|
| Infisical OIDC and Universal Auth login (each also refused), access-token revoke and v4 secrets (read, list, names, update, including with a Universal Auth token, create, 401/403/404/429/503) | HoboInfisicalAdapter | InfisicalApi | HTTP/JSON | `pacts/infisical-api.pact.json` / `consumer/infisical-api.consumer.contract.test.ts`, `test/client.test.ts` (write uncertainty), `test/revoke-retry.model.test.ts` (unconfirmed revokes) | `provider/infisical-api.provider.test.ts` (the local stand-in `test/support/fake-infisical.ts`, always) | pact mock over HTTP + local stand-in + `pactBackedTransport` with `chaosTransport` | provider_verified_against_stand_in |
| Provisioning a store HoBo created: self-hosted bootstrap (and its refusal), project, folder, project identities, OIDC trust and its in-place repair (PATCH, 200/404), bootstrap-identity deletion, token probe (200/401/403), project identity memberships (one page, and two pages of 106) | HoboInfisicalProvisioner | InfisicalAdminApi | HTTP/JSON | `pacts/infisical-admin.pact.json` / `consumer/infisical-admin.consumer.contract.test.ts`, `test/admin.test.ts` | none: hand-authored; shapes from Infisical's OpenAPI document, read 2026-11-12, every response rechecked 2026-12-19 | pact mock over HTTP + `pactBackedTransport` | consumer_only |
| Agent Vault for the owner's proxy: Agent Vault projects, services (one covering several hosts) and proxies (one checked in), registering and rotating HoBo's proxy, its CA, starting, inspecting (session token, a placeholder service) and revoking a session, a 403 | HoboAgentVaultBroker | InfisicalAgentVaultApi | HTTP/JSON | `pacts/infisical-agent-vault.pact.json` / `consumer/infisical-agent-vault.consumer.contract.test.ts`, `test/agent-vault.test.ts` | none: no stand-in serves Agent Vault; shapes from Infisical's OpenAPI document, read 2026-11-23 and 2026-12-18 | pact mock over HTTP + `pactBackedTransport` with `chaosTransport` | consumer_only |
| Organization plan observation: OIDC login (and one with an earlier JWT whose token is later refused), the bound project and its organization (own, another, 401), the organization plan (with and without a slug), and the revoke of the observer's access token | HoboInfisicalPlanObserver | InfisicalOrganizationApi | HTTP/JSON | `pacts/infisical-plan.pact.json` / `test/plan-observer.test.ts` | none: project shape from Infisical's OpenAPI document, plan shape from Infisical's source (the route is not in the document), read 2026-12-18; revoke from Infisical's revoke-access-token reference, read 2026-12-19 | `pactBackedTransport` with a state lifecycle | consumer_only |

## Notes

- The provider side is verified against the local stand-in that every unit
  test uses, not against Infisical: no test contacts Infisical. The pact's
  shapes come from the Infisical API reference cited in its `metadata`.
- Assumed, not observed: a PATCH of a secret that does not exist answers 404
  (the reference documents 404 for the endpoint), which is when the adapter
  creates it with POST.
- No interaction carries a real token, JWT or secret: the values are fixtures.
- Unit tests that replay a pact in process (`test/support/pact-world.ts`)
  assert after each test that every request matched a recorded interaction,
  with its recorded headers and body, and that every scheduled chaos fault
  fired. A fault that replaces the answer before the request reaches the
  replay (`server-error`, `rate-limited`, `network-error`, `timeout`) checks
  only that the request is not retried; `truncated-body`, `malformed-body`
  and a transport error raised after the replay answered also check the
  request against the pact. `client.test.ts` keeps a negative control: a
  write with another token or value is reported as a header or body mismatch.
- Still served by hand, because no pact can record them: answers the
  contract does not allow (a 200 without a proxy token or a secret receipt,
  negative plan limits, a refusal or error that echoes an id or the written
  value, HTTP 408, an Agent Vault project of another type), and paging past
  a full page of 100 (the service-paging case in
  `test/agent-vault.test.ts`, and a membership list that never ends in
  `test/admin.test.ts`), which would need a recorded page of 100
  records. The stateful client and port tests run against the provider-verified
  stand-in.
