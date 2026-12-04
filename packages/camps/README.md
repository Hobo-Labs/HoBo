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
and CUE constraints live in `data-models/`.

## Position in the event architecture

This package hosts no actor and appends nothing to an event store itself — a
`Camp` is an immutable value object. In the platform model it is the snapshot
carried on the `topology.CampComposed` event: composing a camp is the command,
the composition actor and event store live upstream in the deployment stream,
a camp-registry projection folds composed camps into the read model, and
`resolveLocalBindings` is a read-side consumer of that mapping for local dev.
