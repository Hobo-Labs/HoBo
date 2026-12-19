# Fleet sign-in providers

Supply `fleetSignInFactories` and `createIdentityAssertionVerifier` to the Fleet Authority composition. The bundle includes OpenID Connect, GitHub OAuth and AT Protocol sign-in. Each adapter handles its authorization flow and identity claims. Register additional factories using the `SignInProviderFactory` port from `@hobo/fleet-core`.

A verified assertion's `claims` are built from the token's entries, so a claim named `__proto__` is kept as text.

`createIdentityAssertionVerifier` pins each issuer once, ignoring a trailing slash. Listing one issuer twice with the same key set counts once; listing it with two different `jwksUri` values throws when the verifier is created, so a key set is never chosen by list order.
