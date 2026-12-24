# @hobo/codegen

This private workspace owns application code generation, TypeScript project
discovery, trainable discovery, generated declarations and safe output updates.
It also owns the project_codegen Protobuf and CUE contracts, which its tests vet
with the pinned cue from `cueBinary()` in `@hobo/repo-root`. Its inputs are
project files and an optional engine. It has no dependency on a CLI process,
a command parser or a deployment provider.

Use `runCodegen({ projectRoot, check: false })` to write generated artifacts.
With `check: true`, the same engine compares the current tree with its expected
output and raises `HOBO_CODEGEN_DRIFT` on a mismatch. Contract examples merged
from schema variants keep only own keys, so an inherited name such as
`constructor` is never read into an example. The build freshness gate
and stub command can also select the engine directly. Writes and checks both
refuse two artifacts with one normalized path (`HOBO_CODEGEN_UNSAFE_PATH`), and
declaration emit refuses two program sources with different text at one
resolved path (`HOBO_CODEGEN_SOURCE_PARSE`) instead of keeping the last.

Generated trainable exports and ambient `@trainable` method consts never take
a TypeScript reserved word, contextual keyword or global name: codegen checks
them against `TYPESCRIPT_RESERVED_WORDS` and `TYPESCRIPT_GLOBALS` from
`@hobo/core/source-literals` and raises `HOBO_CODEGEN_SOURCE_PARSE`. Source
paths written into generated comments go through
`quoteTypeScriptCommentLine`, so a path cannot end the comment.
Schema examples are checked with the generated schema runtime itself, which
codegen transpiles and loads with `vm.compileFunction` as the body of a
function taking `exports`; no generated text is spliced into another source
string.

The CLI adapters, argument validation, exit codes and user-facing output live
in [@hobo/commands](../commands/README.md). The published commands SDK bundles
the engine and retains its existing codegen exports. Consumers install the
commands SDK without a separate codegen package.

Engine and generated-application tests live here. Tests that invoke CLI verbs
stay with commands. The local CLI contract exercises clean and stale output
through the same entry point the adapter calls.

Generated-application tests link workspace packages, `@types` and the repository test
setup into scratch projects through `repoPath` from `@hobo/repo-root`, and the CUE
contract test runs the cue v0.18.0 that its `cueBinary()` resolves.

Its Vitest configs import the shared settings from the root `vitest.config.ts`
or `vitest.core.config.ts`, never from the repository's `scripts/` through `../`.

### Recovering generated workflows

A workflow run stops when its process dies. Pass `{ idempotent: true }` as the
last argument to `registerStep` or `registerWorkflow` when running the handler
twice does no harm. In a workflow made of a list of steps, each step's own
setting applies. `runWorkflow` with the same run id then repeats the
interrupted handler. Keep the option until every run that started with it has
finished: a run interrupted under it cannot continue without it.

Any other interrupted handler may already have taken effect, so `runWorkflow`
throws `WorkflowInDoubt`. Find out what happened, then record it:

```ts
const runtime = generatedRuntime();
await runtime.inspectWorkflow("ticket.triage", "run-1");
await runtime.settleWorkflow("ticket.triage", "run-1", 0, { kind: "completed", result });
```

`{ kind: "failed", message }` records a failure and `{ kind: "not-applied" }`
allows one more attempt.

Register every step and workflow, then create a sweeper to resume stopped runs
without a caller. It reports runs whose workflow or steps were not registered
when it was created as `unregistered` and leaves them alone. It reads only this runtime's runs. `stop` ends the sweeps.

Several hosts can sweep the same store. When two wake one run together, one
continues it and the other runs nothing. A `runWorkflow` call that loses this
way throws `WorkflowRunClaimed`, with the time the holder's lease ends.

```ts
const stop = runtime
  .createWorkflowSweeper({ onEvent: (event) => console.log(event) })
  .start(30_000);
```

The store must provide `readAll`, as the SQLite and local stores do.

### Measuring binary drift

The tree comparator indexes paths under the tree lock and reads one file at a
time. It compares expected Wasm bytes directly, hashes only drift entries and
treats extra files containing NUL or invalid UTF-8 as binary. Extra text still
uses normalized line endings.

From this package, run the following command to time a clean tree and an
unexpected 16 MiB synthetic Wasm file. Each median covers 11 samples after
one warm-up, including lock acquisition and filesystem reads.

```sh
node --import ../../../../scripts/lib/ts-loader.mts --import ../../../../test/setup/install-sqlite-provider.ts bench/wasm-drift.ts
```
