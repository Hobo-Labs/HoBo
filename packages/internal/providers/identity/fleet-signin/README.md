# Fleet sign-in providers

Supply `fleetSignInFactories` and `createIdentityAssertionVerifier` to the Fleet Authority composition. The bundle includes OpenID Connect, GitHub OAuth and AT Protocol sign-in. Each adapter handles its authorization flow and identity claims. Register additional factories using the `SignInProviderFactory` port from `@hobo/fleet-core`.

A verified assertion's `claims` are built from the token's entries, so a claim named `__proto__` is kept as text. A list becomes its values joined with commas. A comma inside one listed value is written `%2C` (and a literal `%2C` as `%252C`), so the listed group `sales,admins` does not read as the group `admins`. Write a claim rule or a required claim for the listed group `CN=ops,DC=acme` as `CN=ops%2CDC=acme`. A claim sent as one string is kept as it is, so a claim rule reads its commas as separators.

`createIdentityAssertionVerifier` pins each issuer once, ignoring a trailing slash. Listing one issuer twice with the same key set counts once; listing it with two different `jwksUri` values throws when the verifier is created, so a key set is never chosen by list order.

## Contracts

The tests replay these hand-authored pacts through `pactBackedTransport`. No provider has verified these pacts; each one cites the documentation it was written from in its `metadata.evidence`. Every replay must end with no unmatched request and no fidelity violation.

- [`contracts/github-actions-oidc.pact.json`](contracts/github-actions-oidc.pact.json) (hand-authored): GitHub Actions' discovery document and key set, read by `createIdentityAssertionVerifier` in `test/identity/assertions.test.ts`.
- [`contracts/oidc-sign-in.pact.json`](contracts/oidc-sign-in.pact.json) (hand-authored): an enrolled OpenID provider's discovery document, key set and token endpoint, for a confidential and a public client.
- [`contracts/github-oauth.pact.json`](contracts/github-oauth.pact.json) (hand-authored): GitHub's code exchange, including its `bad_verification_code` refusal, and the user and organisation reads.
- [`contracts/atproto-oauth.pact.json`](contracts/atproto-oauth.pact.json) (hand-authored): an AT Protocol authorization server's metadata, pushed authorization request and DPoP-bound token request, first refused with `use_dpop_nonce` and then answered.

A key set's keys and an ID token are provider-state values (a Pact `ProviderState` generator): each test signs with keys it generates, so the pact holds only their shape, and `test/support/pact-worlds.ts` fills them in before the replay. DPoP proofs are signed afresh for every request, so the pact does not record them; the AT Protocol test answers a proof that carries the issued nonce from the state in which that nonce was issued.

## Testing

The package `typecheck` covers every file under `test/`.
