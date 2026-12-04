# @hobo/camps

`camp(name, { envType })` declares a provider-neutral environment. Set
`envType` explicitly for placement and policy, for example
`camp("prod-eu", { envType: "production" })`. The Yard supplies its cloud
provider when it attaches a Camp. Set `runtimeRequirements` to name the
runtimes a Camp needs. Use `resourceMappings` to select a class or resolver
within the Yard provider. Bindles reach Camps through deployment requests.

`resolveLocalBindings` resolves resource references in a local Camp's
`WiringManifest` using the supplied `BindingResolverPort`. See the
[architecture notes](./ADR.md) and the [yard-first placement ADR](../../docs/design/adr/yard-first-placement.md).

Camps are provider-neutral until attached to a Yard and can move between Yards
via Trails. The Yard owns provider selection; Camps do not own Bindles.

Give a Camp a `logicalId` to identify it across independently declared Yard
placements. Its `id` identifies the current placement, and the Yard determines
its provider. Attaching an existing Camp to a new Yard retains its logical ID
and its authored configuration while deriving the new Yard's provider:

```ts
import { camp } from "@hobo/camps";
import { yard } from "@hobo/yards";

const production = camp("production", { envType: "production", logicalId: "checkout/production" });
const east = yard("east", { provider: "aws", camps: [production] });
const west = yard("west", { provider: "gcp", camps: [production] });
// Both placements have logicalId "checkout/production".
```

Declare only the current placement in a CD topology. A live move additionally
uses a Trail to transfer state and cut over; changing the declaration alone
does not transfer data or retire the former provider's resources.

`defaultProvider` / `tiers` / `bindings` on `camp()` are **rejected at parse**
(`Camp must not select a cloud provider`).

## Honest scope

Implemented: parsing/normalizing camp configs into frozen `Camp` values,
canonical manifest hashing (`canonicalManifestHash`, sorted-key sha256), and
`resolveLocalBindings`, which substitutes lazy `${resource.property}` tokens in
a `WiringManifest`'s env through a caller-supplied `BindingResolverPort` — and
refuses any camp whose **derived/inferred** provider is not `local`. Not here: no
deployment, no cloud provider calls, no binding resolver implementation of its own.

## Commands

```bash
pnpm --filter @hobo/camps run build
pnpm --filter @hobo/camps run typecheck
pnpm --filter @hobo/camps run lint
pnpm --filter @hobo/camps run test
```

## Parse, don't validate

Camp construction validates the configuration and freezes its resource mappings
and placement requirements. The Camp keeps its authored local id. Yard
attachment qualifies that id with the Yard's id. `campToContract(camp)` returns
the local id, declared environment, labels and requirements used by selection. The protobuf wire format
and CUE constraints live in `data-models/`. Resolution failures throw
`BindingResolutionError`, and downstream functions accept parsed `Camp` values.

## Position in the event architecture

This package hosts no actor and appends nothing to an event store itself — a
`Camp` is an immutable value object. In the platform model it is the snapshot
carried on the `topology.CampComposed` event: composing a camp is the command,
the composition actor and event store live upstream in the deployment stream,
a camp-registry projection folds composed camps into the read model, and
`resolveLocalBindings` is a read-side consumer of that mapping for local dev.
