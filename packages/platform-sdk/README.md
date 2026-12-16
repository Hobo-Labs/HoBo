# @hobo-labs/platform-sdk

Configure stations, providers, runtime targets and provisioning.

```ts
import { station } from "@hobo-labs/platform-sdk";
```

[Package exports](https://github.com/Hobo-Labs/HoBo/blob/main/packages/platform-sdk/package.json) define the public entry points. The [release build](https://github.com/Hobo-Labs/HoBo/blob/main/scripts/release/bundle-distribution.mts) bundles their private dependencies.

For server-side release operations, import `releaseOperator` from
`@hobo-labs/platform-sdk/operators`. Provide the application name, an
authenticated transport, a deadline and an abort signal. Inspect the release
and its plan before proposing a change. Follow accepted actions with
`operation(response.operationId)` and check the observed state.

The browser entry point exposes Station configuration. Keep authenticated
operator transports and their credentials on the server.

## Discover prebuilt Yard products

Import `prebuiltCatalog` from `@hobo-labs/platform-sdk/providers/prebuilt`
on the server. Call `prebuiltCatalog(yard)(resolveCredential, resolveFields)`
to look up a registered product with `get(productId)`. Both callbacks receive
a credential reference. Use the owner store session for the token or fields.
Discovery builds no resources and reads no credentials.

For an additional native product, share a catalog across the Station's Yards.
Pass `createPrebuiltCatalog([{ providerId, products, registry }])` as the
trusted module's `native.catalog`. Each product ID must be unique. The factory
`registry(yard)` returns a function taking the same two callbacks. Its resolver
must belong to that provider, reconcile immutable releases, and independently
read a physical ID, artifact digest and readiness. Supply plugin scope through
the registered Yard properties. A missing or mismatched resolver is ineligible.

Use `prebuiltAlchemyMapping(mapping, product)` to check the primitive and
prebuilt annotations before planning an Alchemy delivery. Resource reads,
artifact identity and health still require verification at deployment time.
