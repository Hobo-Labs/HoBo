# @hobo/runtime-componentize

The default `hobo build` WebAssembly lane uses `createRealComponentize` and probes
the pinned `componentize-js` 0.25.1 runtime dependency. It strips TypeScript syntax
from the service entry, validates the component-model envelope, and returns the
OCI descriptor and digest of the compiled bytes. The splicer needs
`@bytecodealliance/preview2-shim` 0.17, pinned by the workspace's
`packageExtensions`.

For the built-in world, a single synchronous `health` function returning a plain
string literal can use `componentize-qjs` 0.7.0. This path uses the compact sync
runtime, stubs WASI, and records the engine in artifact metadata. If the native
binding cannot load, or the service computes its result, StarlingMonkey builds
the guest with fetch events disabled. Custom worlds and injected compilers
keep their existing feature settings.

Two builds of the same source and `SOURCE_DATE_EPOCH` give the same bytes and
digest in the built-in world, whatever the source folder, temporary folder or
working directory. Both engines snapshot guest memory at build time, so while
the snapshot runs the build answers the runtime's clock imports from
`SOURCE_DATE_EPOCH` plus one microsecond per read (dates after early 2262 start
there), and its random imports from a stream seeded by the source digest.
StarlingMonkey also runs in a child process with a fixed clock and fixed guest
paths, and its runtime imports are restored after the snapshot.

The built-in world has no host random source. A service that calls `crypto`,
`Math.random` or `performance.now` while its module loads fails to build. Later
`crypto` values come from a generator inside the component that repeats in
every new instance and every service, so do not use them as keys, tokens or unique identifiers.

The package tests build components with both installed engines and run them.
`test/snapshot-inputs.test.ts` covers the runtime rewriting on small modules:
every pinned clock and random import, each kind of instruction operand it has to
skip, and the refusals for an import or instruction it does not know.

`componentize-qjs` embeds a different runtime for Linux, macOS and Windows, so
its digests are comparable only between hosts with the same operating system
(and, on macOS, the same processor). Custom worlds and injected compilers are
not pinned.

`componentizeHelloBindle` returns synthetic bytes with a
`hobo.componentize.contract` custom section, not a runnable component. It is a
fixture for tests that inject it; no default build selects it. Source paths are
normalized to `/` separators before they are sorted, so the source list and the
contract digest are the same on Windows and POSIX hosts.
`test/fixtures/hello-bindle.digest.json` records the fixture's digest. The digest
covers the pinned toolchain versions, so update it when a pin moves. The tests
read the versions themselves from `PINNED_TOOLCHAIN`.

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

This workspace is internal to HoBo.
