Executable PACT consumer evidence for `@hobo/identity-core` service boundaries.

| Pact | Boundary |
|---|---|
| [`pacts/identity-boundary.pact.json`](./pacts/identity-boundary.pact.json) | Gateway verifies attested-workload JWT-SVID via OIDC JWKS (identity service boundary) |

[`test/contracts/session-authorization.pact.test.ts`](../test/contracts/session-authorization.pact.test.ts)
holds the end-user authorization contract, `hobo.identity.v1`. A session
authority answers a handle with a grant, and `authorizeSession` decides from
it. The records are `SessionRequest` and `SessionGrant` in
[`data-models/session_authorization.proto`](../data-models/session_authorization.proto),
with their rules in the CUE file beside it. `authorizeSession` parses both
through the constructors generated from that CUE, so a grant that breaks a rule
is denied. The Pact is generated during the test and is not committed.

Run consumer tests:

```sh
pnpm --filter @hobo/identity-core test:contract:consumer
```
