# @hobo/secrets-infisical PACT inventory

The boundary is Infisical's HTTP API: OIDC and Universal Auth login, revoking
an access token the adapter obtained, and the v4 secrets endpoints. The pact records the requests the adapter makes, exactly
(query order included), and the answers it must handle: success, a refused
login, 400, 401, 403 and 404. Infisical documents no 429 or 503 for these
endpoints, so rate limiting and outages are `chaosTransport` faults
(`rate-limited`, `server-error`), not interactions.

| Boundary | Consumer | Provider | Protocol | Pact file/test | Provider verification | Mock used | Status |
|----------|----------|----------|----------|----------------|----------------------|-----------|--------|
| Infisical OIDC and Universal Auth login (each also refused, and a spent one-use client secret), access-token revoke and v4 secrets (read, a hidden value, an earlier version, list, names, create with HoBo's mark, a create refused because the entry exists, describing it with and without the mark or the permission, update, including with a Universal Auth token, an approval, 400/401/403/404) and project identity memberships from `GET /api/v1/projects/{projectId}/memberships/identities` (two pages, another project) | HoboInfisicalAdapter | InfisicalApi | HTTP/JSON | `pacts/infisical-api.pact.json` / `consumer/infisical-api.consumer.contract.test.ts`, `test/client.test.ts`, `test/secrets-port.test.ts`, `test/revoke-retry.model.test.ts` (unconfirmed revokes) | none: no stand-in serves the API; every interaction checked against Infisical's pinned OpenAPI document by `test/openapi-conformance.test.ts` | pact mock over HTTP + `pactBackedTransport` with a state lifecycle and `chaosTransport` | consumer_only |
| Provisioning a store HoBo created: self-hosted bootstrap (and its refusal), project and its lookup by slug (200/404), folder and the folder list, project identities, one identity with and without HoBo's mark (in a project and in the organization), OIDC trust and its in-place repair (PATCH, 200/404), bootstrap-identity deletion, token probe (200/401/403), project identity memberships (one page, two pages of 106, and an organization identity added to the project) | HoboInfisicalProvisioner | InfisicalAdminApi | HTTP/JSON | `pacts/infisical-admin.pact.json` / `consumer/infisical-admin.consumer.contract.test.ts`, `test/admin.test.ts` | none: hand-authored; shapes from Infisical's OpenAPI document, read 2026-11-12, every response rechecked 2026-12-19 | pact mock over HTTP + `pactBackedTransport` | consumer_only |
| Agent Vault for the owner's proxy: Agent Vault projects, services (one covering several hosts) and proxies (one checked in), registering and rotating HoBo's proxy, its CA, starting, inspecting (session token, a placeholder service) and revoking a session, a 403 | HoboAgentVaultBroker | InfisicalAgentVaultApi | HTTP/JSON | `pacts/infisical-agent-vault.pact.json` / `consumer/infisical-agent-vault.consumer.contract.test.ts`, `test/agent-vault.test.ts` | none: no stand-in serves Agent Vault; shapes from Infisical's OpenAPI document, read 2026-11-23 and 2026-12-18 | pact mock over HTTP + `pactBackedTransport` with `chaosTransport` | consumer_only |
| Organization plan observation: OIDC login (and one with an earlier JWT whose token is later refused), the bound project and its organization (own, another, 401), the organization plan (with and without a slug), and the revoke of the observer's access token | HoboInfisicalPlanObserver | InfisicalOrganizationApi | HTTP/JSON | `pacts/infisical-plan.pact.json` / `test/plan-observer.test.ts` | none: project shape from Infisical's OpenAPI document, plan shape from Infisical's source (the route is not in the document), read 2026-12-18; revoke from Infisical's revoke-access-token reference, read 2026-12-19 | `pactBackedTransport` with a state lifecycle | consumer_only |

## Notes

- No provider verification runs and no test contacts Infisical. The pacts are
  hand-authored from the Infisical API reference cited in their `metadata`;
  the `InfisicalApi` interactions after the membership pages were added by
  hand for the stateful client and port tests, which replay them in process.
- `test/openapi-conformance.test.ts` holds every interaction of the four
  pacts to Infisical's OpenAPI document, pinned in
  [`openapi/infisical.openapi.json`](openapi/infisical.openapi.json) with the
  URL, retrieval date and SHA-256 of the document it was cut from: each method,
  path, query key and status must be documented, and each request and response
  body must be valid against the documented schema, required fields included.
  The one departure it allows is the organization plan route, which Infisical's
  license router serves but the document does not list. Refresh the pin with
  `pnpm --filter @hobo/secrets-infisical run openapi:pin` (it fetches the
  document; `-- --from <file>` pins a downloaded copy).
- Stateful sequences pick a recorded answer with a `PactLifecycle`
  (`stateLifecycle` in `test/support/pact-world.ts`): an expired access token
  answers 401 until the next login, an owner's create answers 400 once the
  entry exists, a created secret appears in the names list, and a one-use client
  secret is refused after its first login.
- Read from Infisical's source, not observed: a create of a key that exists
  answers 400, and an update without `secretMetadata` keeps the metadata the
  entry has.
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
  `test/admin.test.ts` and `test/client.test.ts`), which would need recorded
  pages of 100 records. A full first membership page and hostile membership
  records replace the recorded answer only after the request matched the pact.
