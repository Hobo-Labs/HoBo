# `@hobo/secrets-1password` PACT inventory

The boundary is the official 1Password SDK's client, as the adapter calls it.
The SDK is in-process, so the pact records each call as a pseudo-HTTP request
(`POST /sdk/<call>`, the call's arguments as the body) and its result. The
consumer test answers the adapter's calls from the pact's mock. The unit tests
answer them from `pactBackedTransport` worlds over the interactions of the
provider states they need, with a `PactLifecycle` ordering the recorded
answers, and check after each test that every call matched an interaction
with its recorded body.

| Boundary | Consumer | Provider | Protocol | Pact file/test | Provider verification | Mock used | Status |
|----------|----------|----------|----------|----------------|----------------------|-----------|--------|
| 1Password SDK `client.items` (list, get, create, put, delete, not found; an empty vault, an update, one and two racing claims, a repeated title with and without creation times, an item the owner made) | HoboOnePasswordAdapter | OnePasswordSdk | in-process SDK calls (pseudo-HTTP) | `pacts/1password-sdk.pact.json` / `consumer/1password-sdk.consumer.contract.test.ts`, `test/secrets-port.test.ts` | none: shapes from the SDK's type declarations | pact mock + `pactBackedTransport` with a state lifecycle | consumer_only |

## Notes

- Shapes come from the SDK's published type declarations (`@1password/sdk` 0.4.0,
  read 2026-11-12). No test loads the SDK or contacts 1Password.
- No interaction carries a real token or value: the values are fixtures.
- Still served by hand, because no pact can record it: an SDK error whose
  message quotes a value. `test/secrets-port.test.ts` raises it only after the
  pact world has matched the request.
