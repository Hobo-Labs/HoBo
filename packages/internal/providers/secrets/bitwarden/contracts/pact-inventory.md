# `@hobo/secrets-bitwarden` PACT inventory

The boundary is the official Bitwarden SDK's client, as the adapter calls it.
The SDK is in-process, so the pact records each call as a pseudo-HTTP request
(`POST /sdk/<call>`, the call's arguments as the body) and its result. The
consumer test answers the adapter's calls from the pact's mock. The unit tests
answer them from `pactBackedTransport` worlds over the interactions of the
provider states they need, with a `PactLifecycle` ordering the recorded
answers, and check after each test that every call matched an interaction
with its recorded body.

| Boundary | Consumer | Provider | Protocol | Pact file/test | Provider verification | Mock used | Status |
|----------|----------|----------|----------|----------------|----------------------|-----------|--------|
| Bitwarden Secrets Manager SDK `client.secrets()` (list, get, create, update, delete, not found; an empty project, an update, the key in another project, one and two racing claims, a repeated key, a secret the owner made) | HoboBitwardenAdapter | BitwardenSecretsManagerSdk | in-process SDK calls (pseudo-HTTP) | `pacts/bitwarden-sdk.pact.json` / `consumer/bitwarden-sdk.consumer.contract.test.ts`, `test/secrets-port.test.ts` | none: shapes from the SDK's type declarations | pact mock + `pactBackedTransport` with a state lifecycle | consumer_only |

## Notes

- Shapes come from the SDK's published type declarations (`@bitwarden/sdk-napi` 1.0.0,
  read 2026-11-12). No test loads the SDK or contacts Bitwarden.
- No interaction carries a real token or value: the values are fixtures.
- Still served by hand, because no pact can record it: an SDK error whose
  message quotes a value. `test/secrets-port.test.ts` raises it only after the
  pact world has matched the request.
