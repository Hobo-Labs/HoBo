# @hobo/runtime-componentize

Deterministic **TypeScript → wasm component contract artifact → OCI descriptor**
boundary consumed by `examples/hello-bindle`, `hobo build`, and stage-gate /
conformance slices.

## HONEST SCOPE — synthetic wasm contract bytes (not real jco)

**This package does not run a production jco / `componentize-js` / `wasm-tools`
pipeline.** `componentizeHelloBindle` builds **synthetic, contract-shaped wasm
bytes** via `buildWasmContractBytes` in `src/componentize.ts`:

- standard wasm module header / magic (`\0asm` + version)
- a custom section named `hobo.componentize.contract` carrying canonicalized
  JSON metadata (schema, WIT world, pinned toolchain pins, source digests,
  smoke export expectations)

Artifacts are valid enough for `WebAssembly.validate`, digest parity, and
boundary/Pact tests. They are **not** guest modules produced by compiling
TypeScript through the pinned jco/`componentize-js` toolchain. Toolchain version
pins in `PINNED_TOOLCHAIN` document intended real-pipeline targets; the real
pipeline remains deferred (ship remediation residual **H-E3b**).

The optional real path (`createRealComponentize`) runs `componentize-js` 0.21, whose splicer needs `@bytecodealliance/preview2-shim` 0.17. `pnpm-workspace.yaml` declares that dependency through `packageExtensions`, because the package does not, and a hoisted 0.31 shim cannot see the `wit` folder the run writes under the temporary directory.

Do not market `@hobo/runtime-componentize` output as a portable production WASM membrane
until a real componentize path lands.

## Parse, don't validate

`componentizeHelloBindle` takes a `SourceDateEpoch`, which only `parseSourceDateEpoch` builds, and parses its pinned-toolchain input up front (failing closed on
skew or nondeterminism) and returns parsed, derived types — `WasmComponentArtifact` and
`ComponentizeResult` — so raw DTOs never cross the build seam. `validateWasmComponentArtifact`
re-parses artifact bytes and contract metadata before any consumer uses them. Wire forms live in
`data-models/componentize.proto` with CUE constraints alongside.

`parseSourceDateEpoch` accepts a nonnegative whole
number of Unix seconds up to `8640000000000`, a four-digit-year ISO calendar
date, or an ISO date and time with an explicit `Z` or numeric offset. The time
may include seconds with up to three fractional digits. Fractional seconds are
rounded down when passed to the toolchain. Ambiguous local times, impossible
calendar dates, pre-epoch times and larger values are rejected by the parser, so
no builder can receive them; `hobo build` parses `SOURCE_DATE_EPOCH` when it reads
the request.
Existing configurations using those previously accepted forms need an explicit,
valid timestamp.

## Position in the event architecture

This package is a pure, deterministic build function: it hosts no actor, appends nothing to an
event store, and maintains no projection or materialized view of its own. Its artifacts enter the
control plane downstream — the build/deploy lanes that consume `@hobo/runtime-componentize` record
component digests as events, and the artifact itself is a content-addressed snapshot (digest +
contract metadata) that those read stores reference. Commands and events describing builds are
owned by the consuming packages (`@hobo/commands`, `@hobo/stage-gate`, `@hobo/cli`), not declared here.

## Pre-release

`@hobo/runtime-componentize` is monorepo-internal at `0.0.1` and **not published to npm**
as a supported external toolchain.

The published SDK package is `@hobo-labs/runtime-componentize`.
