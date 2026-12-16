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

Use the same trusted provider registration on the server and in the CLI
Station module. Keep the registered Yard objects intact when defining the
Station and Junctions. The following example assumes a configured Alchemy Yard
with durable state and a native Yard with its own provider scope.

```ts
import { defineStation } from "@hobo-labs/platform-sdk/orchestration";
import {
  discoverYardDeliveries,
  type YardProviderDiscovery,
} from "@hobo-labs/platform-sdk/providers/prebuilt";
import { cloud, host, state } from "./operator-config.js";

export const station = defineStation("shop", { yards: [cloud, host] });
export const providers = [
  { yard: cloud, alchemy: { state } },
  { yard: host, native: { credentialRef: "owner://DEPLOY" } },
] satisfies YardProviderDiscovery;

const available = discoverYardDeliveries(station, providers);
```

If the Station also defines explicit `deliveries`, use
`parseYardDeliveries(station, { providers, deliveries })` to check them
together. Each product must resolve to one binding on the registered Yard.
Keep the discovered list local to avoid registering a product twice.
The CD host checks Junction membership, grants, approvals and fencing before
executing any delivery.

Import `validateApplication` and `applicationServices` from
`@hobo-labs/platform-sdk/providers/prebuilt/application` to validate a
manifest and read retained services in dependency order. For each service,
`yardArtifact(app)` from `providers/prebuilt` derives the immutable image
reference or file digest. Record the chosen delivery's `bindingKey` and
`projectionDigest` with the approved release. Pass that release to
`prepare`, call `apply` and check `observe` for the resulting physical ID,
expected digest and readiness. Alchemy can report the previous artifact
before an update. Never infer successful delivery from an apply receipt alone.

Use the immutable `prebuiltNativeProducts` list to enumerate built-in provider
and product IDs. Only discovered deliveries are eligible on a given Yard.
For individual native resolver lookups, call
`prebuiltCatalog(yard)(resolveCredential, resolveFields)`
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

Retain both the resource records and the stack output in the Alchemy state backend.
The Alchemy integration checks the saved owner and resource name before a
write. After a restart, reopen the same backend and call `observe()` to read
the live resource. If the receipt is missing or belongs to a different owner,
reconcile the state with the enrolled Yard before attempting another release.

## Run reviewed deliveries from an operator host

Import `createReviewedDelivery` and `ReviewedDeliveryPorts` from
`@hobo-labs/platform-sdk/operators`. Supply the reviewed graph, a reader
for the current inputs, target adapters, grant checks and verification
ports. Bind the result to the tenant's authenticated host and durable
journal with `delivery.bind(host)`. Admission validates and claims the
reviewed generation. The continuation worker checks current grants, price,
Camp leases and cutover policy before dispatch. Keep credentials in the host.
Read operation receipts to track completion after an interrupted request.

## Test a prebuilt provider

Use `assertPrebuiltConformance` from
`@hobo-labs/platform-sdk/testing/providers` with isolated, disposable
fixtures only. It applies releases and rolls back the target. Supply
`previous` and `promoted` for the same target Camp and `staging` for a
different Camp with the candidate Freight. Each fixture supplies a
`release`, an independently expected `physicalId` and an `open()` function
that reopens discovery against persistent fixture state. Instrument the
provider boundary so `measure()` returns cumulative `reads`, `writes`
and `builds`. Count logical mutations once regardless of polling.

Set `rollback` to `"reuse"` for retained revisions or `"restore"` for
an in-place update. The suite checks fresh readback after each simulated
lost response, immutable bytes, resource identity, readiness, mutation
count and zero builds. The returned receipts describe the fixtures only.
Live qualification still requires observations from the actual provider.
