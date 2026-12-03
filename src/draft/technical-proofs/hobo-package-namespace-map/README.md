# HoBo Package Namespace Map POC

This POC captures the HOBO-58 namespace decision as executable data. It mirrors
`docs/design/package-namespaces.md` and gives future boundary lint a concrete
shape to adopt when the monorepo package graph exists.

## Run

```bash
npm test
```

or from the repo root:

```bash
npm --prefix src/draft/technical-proofs/hobo-package-namespace-map test
```

## Contract

- App authoring symbols resolve to `@hobo/core/bindles` or `@hobo/runtime`.
- Topology factories stay in `@hobo/core/camps`, `@hobo/core/yards`, and
  `@hobo/junctions`.
- Operator/self-host symbols resolve to npm `@hobo/sdk`.
- `@hobo/core/bindles` does not re-export topology, runtime control flow, or operator
  SDK symbols.
- `secret()` and `secretRef()` are both app authoring symbols, but the former is
  a managed secret resource and the latter is a config-value reference.
