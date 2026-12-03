# @hobo-draft/bindles-resource-catalog

> **Promoted to `packages/core/` (S1-13 / HOBO-602).** Production implementation lives in `@hobo/core/bindles`; this draft proof remains as the HOBO-37 reference.

POC for HOBO-37: the `@hobo/core/bindles` resource catalog declaration surface.

This draft package proves the M0 contract before generated `hobo:sdk` bindings exist:

- every resource in the expected catalog has exactly one exported catalog factory, and `search` is not one;
- each handle records stable identity, `portRef`, and the type marker for its `.allow()` verbs;
- verb methods return inert descriptors that explicitly lower to future generated `hobo:sdk` bindings;
- `secret()` and `secretRef()` are distinct symbols;
- `search` remains a query-side `data(...).query(...)` capability, not a catalog factory.

Out of scope for this POC: collection, manifest emission, provider options, topology objects, codegen, and authoring new WIT.
