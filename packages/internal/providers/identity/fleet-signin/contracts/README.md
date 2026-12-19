# Sign-in contracts

The Fleet sign-in adapter reads an enrolled issuer’s OpenID discovery document. The pact is hand-authored from the OpenID Connect Discovery 1.0 specification listed in its `metadata.sources`. No provider has verified this pact. [Discovery interaction](./oidc-discovery.pact.json) · [Adapter replay](../test/signin/discovery-pact.test.ts)

The replay drives the adapter through `pactBackedTransport` from `@hobo/testing-core` and requires every request to match the recorded interaction with no fidelity violation. It checks that the authorization URL binds the original state, nonce and PKCE challenge, that discovery refuses redirects, and that a document naming another issuer is refused. That last case changes only the `issuer` field of the recorded answer. A discovery request that does not ask for JSON is reported as a header mismatch.
