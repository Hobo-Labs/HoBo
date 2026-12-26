# @hobo/schema-tools

The production protobuf/CUE codegen orchestrator (ADR-0037). The `hobo-codegen`
CLI runs protoc 37.0 with in-process protoc-gen-es and CUE validation over every package that
opts in by giving its `data-models/` a `buf.yaml` module marker; generated
TypeScript lands in each package's checked-in `src/_generated/`, and
`hobo-codegen --check` is the drift gate CI runs. That directory belongs only
to protobuf codegen; other generators use a suffixed sibling such as
`src/_generated-assets/` or `src/_generated-art/`. See [Architecture record](https://linear.app/quickdeploy-ai/document/schema-tools-architecture-record-archived-e4f32f59466a).

Keep `@bufbuild/protobuf` and `@bufbuild/protoc-gen-es` at the same exact
version across the workspace. A second runtime version can make generated
messages incompatible at package boundaries. When upgrading, update the SDK
bundle dependency contract, regenerate with `pnpm run codegen`, and run
`pnpm run codegen:check` to check the generated bindings and CUE fixtures.

A package may declare `data-models/buf.gen.yaml` when its generated module format
requires package-specific options, such as `import_extension=js` for cross-file
Node ESM records. Generation and drift checking select the same local template;
packages without one continue using the root template.

The repository's drift and schema checks reuse the `codegen`, `cue`, `cue-ts`,
`discover`, `parse` and `types` modules, which the package exports. Those checks
run before a build, so they name the modules through the root import map
(`#hobo/schema-tools/<module>`).

## Tool selection

Only protoc may compile descriptors. Only protoc-gen-es may emit TypeScript
bindings. Use the repository CUE version for validation and the Go integration.
If the cached CUE executable fails its version check, validation stops and
the cache stays intact. Run `mise install` and put the pinned CUE on PATH.

Generation uses up to four concurrent cue-ts processes, each handling up to
16 schema directories. The Go helper reuses files parsed by the CUE loader.
The orchestrator checks each directory against the requested order before
writing generated files.

Single fixtures use `cue vet` directly. Packages with multiple fixtures send
one request to `cue-ts vet`.
The helper builds each distinct schema file set once, then unifies each JSON
record with its selected definition and checks concreteness. If a record
disagrees with its expected outcome, the selector is missing, or the helper
cannot evaluate the input, the orchestrator repeats that package with
`cue vet` to preserve the diagnostic for each fixture. Helper process and
file read errors fail the run. Up to four packages run concurrently during
validation and drift checks. Write mode still emits one package at a time.

### Full pipeline measurements

On Linux x64 with four CPUs, Go 1.26.12, GOMAXPROCS=4, CUE 0.18.1 and
Node 24.19.0, the 101-package run at `a8ad05f30` made 596 fixture
validation calls. Batching reduced this to 34 helper calls.

| CLI mode | Baseline median | Batched median |
| --- | ---: | ---: |
| `pnpm run codegen` | 22.684 s | 13.155 s |
| `pnpm run codegen:check` | 25.533 s | 13.498 s |

Run the source CLI from the repository root with the same dependencies
and inputs for both revisions. Warm each mode once per revision, then
alternate which revision runs first over five pairs. Compare the CLI's
`durationMs` values, which include discovery, validation, schema extraction,
protobuf compilation and TypeScript emission. Check mode also compares
the staged output. Check the generated trees with Git after every write.
All runs reported CLEAN and writes left the tracked outputs unchanged.

### Schema extraction measurements

On Linux x64 with Go 1.26.11 and GOMAXPROCS=4, extracting 216 tracked
schema directories took a median 2.71 s at a02c2cfa4 and 1.88 s with batching
and parse reuse. The benchmark ran the stripped binaries sequentially,
alternated order for seven measured pairs after a warmup pair, and captured
stdout. The flattened JSON results matched for every run. These times exclude
fixture vetting, protobuf generation and TypeScript emission.

In a separate four-core run, with GOMAXPROCS=2 per process and JSON decoding
included, the median across five shuffled rounds was 1.669 s for one worker,
0.946 s for two, 0.713 s for four and 0.746 s for six. Four workers with
batches of eight or 32 took 0.718 s and 0.915 s respectively. Each result
matched the sequential baseline across all 216 directories.

The TypeScript 7.1 content mapper in `scripts/checks/model-mapper` checks
selected CUE and protobuf declarations with `noEmit`. Keep runtime validation
and wire generation in this pipeline. The mapper does not produce those files.

Source checkouts reuse up to four stripped cue-ts executables per platform
and architecture in `tools/schema-tools/node_modules/.cache/hobo-cue-ts-v2/`.
Each process builds and runs a private copy. Go checks its build ID and may
reuse its linked executable. Completed outputs are published atomically for
other processes. Private copies are cleaned up on a best-effort basis after a
failed build or normal process exit. Abnormal termination or locked files may
leave them behind. Release bundles still use their shipped binary.

A replacement must consistently beat the incumbent on the same repository
inputs with warmups, alternating order, repeated medians and all conversions
included. Verify generated source parity, invalid input diagnostics, wire
compatibility and supported platforms. Replace all callers, pins and the CI
guard in the same change. Keep competing tools outside workspace dependencies.

## Honest scope

The generator discovers schema modules in `packages/`, `apps/`, `examples/`
and `tools/` using the workspace layout. It provides protoc-based
generation, fixture vetting against `data-models/fixtures/{valid,invalid}/`,
drift detection, and the JSON `CodegenReport` envelope with its exit-code
mapping. The drift gate compares regenerated output with the checked-in tree.
Schema registries and runtime validation are outside its scope.

Packages with multiple independent CUE schemas can place a schema's corpus under
`data-models/fixtures/<schema-basename>/{valid,invalid}/`. For example,
`composition.cue` uses `fixtures/composition/valid/` and
`fixtures/composition/invalid/`; these records are checked only against
`#Composition`. Flat `fixtures/{valid,invalid}/` corpora keep their package-wide
meaning and are still checked against every schema, even when scoped corpora
exist. Every valid record must pass and every invalid record must fail. An
invalid record counts as rejected only when CUE reports a constraint violation:
if the schema lacks the definition derived from its filename, or the record is
not valid JSON, the record is reported as unchecked. Real-CUE regressions in
`test/cue-schema-scoped-fixtures.test.ts` pin both directions, cross-schema
mismatches, unchecked negative controls and legacy compatibility.

## Parsers generated from CUE

`hobo-codegen` also turns every CUE definition in a package's `data-models/`
into TypeScript, through [`tools/cue-ts`](../cue-ts/README.md) (a Go module,
so codegen needs the Go toolchain pinned in `mise.toml`, and finds that module
beside this package, so it runs only inside the HoBo checkout). The tests find
repository files through [`@hobo/repo-root`](../repo-root), a dev dependency:
the package boundary check refuses a runtime import of tooling. Output lands in
`src/_generated/cue/`, one folder per CUE `package` clause:

- `types.ts`: one type per definition (json-schema-to-typescript);
- `validate.ts`: Ajv standalone validators with the Ajv runtime inlined;
- `parse.ts`: `parse<Def>` and `check<Def>` over `@hobo/core/cue`, returning
  the deep-frozen value branded `Parsed<"Def", T>`. The package whose
  `package.json` names `@hobo/core` imports its own `src/cue.ts` by relative
  path; codegen finds it by that name, not by its directory. A package whose
  `dependencies` do not list `@hobo/core`, such as the separately published
  `@hobo/economics-pricing`, gets a generated copy of that runtime at
  `src/_generated/cue/cue.ts` and imports it instead;
- `schema.ts`: only when the package's `package.json` sets
  `"hobo": { "cueJsonSchema": true }`, the package's JSON Schema as
  `definitions`, for consumers such as a form or a generative UI library that
  read JSON Schema rather than TypeScript (its `$defs` are built with
  `Object.fromEntries`, so a definition named like `__proto__` stays data);
- `coverage.json`: every definition, and for each unsupported one the
  constructs that block it with `file:line`.

A definition `cue-ts` cannot lower gets no parser and no fallback. Take the
branded type at the boundary instead of re-checking a CUE rule in TypeScript;
to cover a blocked definition, extend `tools/cue-ts` (its coverage command
ranks blockers by how many definitions each one holds back). `--check` treats
the generated parsers like protobuf output: any drift fails.

Fixture and drift checks each run up to two packages at a time and report
results in package order. Generation that writes into the checkout stays
serial. Drift checks share a temporary Node compile cache across generator processes.
The codegen pass resolves CUE once for all packages. Valid JSON records for
one definition share a `cue vet` invocation when they fit the command line.
A failed batch is retried file by file for sorted diagnostics. Invalid records
always run individually so each must fail independently. Process errors and
unexpected exit codes fail the gate.

`pnpm run verify:full` runs the drift check through `test:schema`. Use
`pnpm run codegen:check` for the standalone check.

## Commands

```bash
pnpm --filter @hobo/schema-tools run build
pnpm --filter @hobo/schema-tools run typecheck   # src, then src + test/ (tsconfig.test.json)
pnpm --filter @hobo/schema-tools run lint
pnpm --filter @hobo/schema-tools run test
```

Offline failure tests mock `fetch`; they never depend on a real CUE download
failing on the host. Toolchain selection requires a successful version probe
with the pinned CUE version. When no CUE is cached or on `PATH`, the release
archive is downloaded through `fetchPinned` from `@hobo/core/fetch-pinned`
against the sha256 that `mise.lock` pins for that archive
(`pinnedCueArchiveDigest`). An archive `mise.lock` does not pin is refused, and
so is one that does not unpack to a `cue` binary.

The package tests run codegen against a temporary copy of
`test/fixtures/codegen-packages`, never the live checkout, so a test in another
package writing generated files at the same time cannot show up as drift.
Repository-wide drift is the job of `pnpm run codegen:check`.

## Parse, don't validate

CLI argv crosses one parser boundary and becomes the frozen derived type
`CodegenInvocation`; downstream code never sees raw argv. The report is itself
a derived type built by `createCodegenReport` (`CodegenReport`, with
`DriftEntry` and `CueViolation` members and `parseCodegenStatus` for the status
enum) — parse, don't validate. The report's wire form lives in
`data-models/hobo/schematools/codegen_report.proto` with CUE constraints in
`data-models/codegen_report.cue`.

## Position in the event architecture

This package is build-time tooling: it hosts no actor, appends nothing to an
event store, and serves no runtime read store. A codegen run is a deterministic
command; the checked-in `src/_generated/` trees are the snapshot the drift gate
compares against, `--check` folds tree-vs-regenerated output into a drift
projection, and CI consumes the report envelope as a pipeline fact.

Preflight checks the local buf template before resolving/downloading CUE, so a
missing template fails immediately without requiring network or toolchain setup.
The CUE lane needs the binary pinned in mise.toml on PATH or in the documented local
cache. A missing binary is a setup failure, not a passing schema check.
`test/cli-error-paths.test.ts` and `test/cue-helpers-and-formatting.test.ts` pin
preflight diagnostics and JSON error envelopes; `test/codegen-pipeline.test.ts`
exercises real generation, drift checks, and valid/invalid CUE fixtures.
