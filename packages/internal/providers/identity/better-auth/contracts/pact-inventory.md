# @hobo/identity-better-auth PACT inventory

This package is pure: it parses, maps, and describes. Its boundary is therefore
an in-process, HTTP-shaped one — the authoring/plan surface hands it an authored
config or a verified claim set and gets back a parsed record, a mapped
principal, or a refusal carrying a `code` and remediation.

| Boundary | Consumer | Provider | Protocol | Pact file/test | Provider verification | Mock used | Status |
|----------|----------|----------|----------|----------------|----------------------|-----------|--------|
| Better Auth issuer adapter surface (config parse, claims mapping, runtime gate) | HoboAuthAuthoring | HoboBetterAuthAdapter | in-process HTTP-shaped | `pacts/better-auth-issuer-boundary.pact.json` | `test/issuer-boundary-pact.test.ts` | none | provider_verified in process |

## Notes

- The replay sends all six recorded requests to `parseBetterAuthConfig`,
  `mapClaimsToPrincipal` and `assertBetterAuthRuntimeAvailable`, and compares
  each whole response body. The test supplies the HTTP routes and status codes,
  because this package serves none.
- Four of the six interactions are refusals: an inline secret, a missing
  `basePath`, an unmapped claim and an absent runtime.
- The signing secret appears only as a `hobo-secret://` locator. The
  inline-secret interaction proves that a value is refused.
- No deployed Better Auth issuer has verified this Pact, and no result is
  published to a Pact Broker.
