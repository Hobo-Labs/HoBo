# Identity contracts

Pact evidence for the `@hobo/identity-core` service boundaries.

| Pact | Boundary | Provider that answers in the test |
| --- | --- | --- |
| [`identity-boundary`](./pacts/identity-boundary.pact.json) | The gateway reads the identity service's contract evidence. | `IdentityService.contractEvidence()` in [`identity-boundary.test.ts`](./consumer/identity-boundary.test.ts) |
| [`auth-jwks-issuer`](./pacts/auth-jwks-issuer.pact.json) | A verifier reads the signing keys at the discovery document's `jwks_uri`. | `JwtSvidIssuer` after a key rollover in [`auth-jwks-issuer.test.ts`](./consumer/auth-jwks-issuer.test.ts). Tokens signed by the old and the new key both verify against the published set. |
| [`provider-sts`](./pacts/provider-sts.pact.json) | An SVID-bound OIDC assertion is exchanged for a narrowed provider token. | `createInMemoryProviderStsExchange` in [`provider-sts.test.ts`](./consumer/provider-sts.test.ts) |

[`test/contracts/session-authorization.pact.test.ts`](../test/contracts/session-authorization.pact.test.ts)
holds the end-user authorization contract, `hobo.identity.v1`. A session
authority answers a handle with a grant, and `authorizeSession` decides from
it. The records are `SessionRequest` and `EndUserSessionGrant` in
[`data-models/session_authorization.proto`](../data-models/session_authorization.proto),
with their rules in the CUE file beside it. `authorizeSession` parses both
through the constructors generated from that CUE, so a grant that breaks a rule
is denied. The Pact is generated during the test and is not committed.

Run them with:

```sh
pnpm --filter @hobo/identity-core test:contract:consumer
```

All three providers run in process. No deployed issuer, identity service or
cloud STS has verified these Pacts, and no results are published to a Pact Broker.
