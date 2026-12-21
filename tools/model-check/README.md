# @hobo/model-check

Runs a TLA+ model with the pinned model checkers, and with TLC as a reference
when asked.
Packages keep their model checks (`model/check-*.mts`) beside their
specifications and import this package by name, so a check no longer reaches
the repository's `scripts/` through a hand-counted `../` path that breaks when
the package moves.

The package exports its TypeScript source, so `node model/check-*.mts` runs a
check with Node type stripping and nothing has to be built first.

| Export | What |
|---|---|
| `runModelCheck(args, options)` | Runs TLC arguments with `tla-next`, falling back to `tla` where `tla-next` declines (`DECLINED`). `HOBO_MODEL_CHECKER=tlc` runs TLC itself from the jar `TLA2TOOLS` names; `differential` runs both and throws when their verdicts differ. |
| `runModelCheckAsync(args, options)` | The same, without blocking the event loop. |
| `runBoundedModelCheck(args, cwd)` | `runModelCheck` with the default bounds. |
| `createModelCheck(scratch, moduleName)` | A `check(name, source, cfg, invariant?)` that expects a pass, or a counterexample to `invariant`. |
| `assertModelCheckExited(result)` | Throws when a checker was killed rather than exiting. |
| `verdict(result)`, `sameVerdict(left, right)` | The outcome (`pass`, `invariant <name>`, `action <name>`, `temporal`, `deadlock`, `error <status>`) and distinct-state count a run reports, and whether two agree. |
| `defaultCheckers()`, `tlcChecker(jar, tmp)`, `checkerArgs(checker, args)`, `DECLINED` | The checkers and how TLC arguments are adapted to each. |

```ts
import { createModelCheck } from "@hobo/model-check";

const check = createModelCheck(scratch, "TopicPolicy");
check("TopicPolicyHolds", source, config);
check("TopicPolicyBroken", mutated, config, "Safe");
```

Run as a script, `node src/model-check.mts <tlc arguments>` checks one model
in the current directory.

`data-models/model_check.{proto,cue}` describe a `Verdict`.
`test/model-check.test.ts` runs the comparison against fake checkers under
`node --test`, as the pricing model lane runs it.

## Native verification on Linux x86-64

Run `bash tools/model-check/install-native.sh` at the repository root. This
downloads the [tlc-rs 0.4.0](https://github.com/samuraisatoshi/tlc-rs/releases/tag/v0.4.0)
and [Yices 2.8.0](https://github.com/SRI-CSL/yices2/releases/tag/yices-2.8.0)
release archives, checks their SHA-256 digests, and installs only the verified
executables into the user cache. Normal verification makes no network request
for either executable. A missing tool leaves its original engine in place.
A mismatched executable fails the check. To run the original engines for a
comparison, point XDG_CACHE_HOME at a fresh empty directory.

The CLI and both library entry points select tlc-rs only for measured inputs
and supported single-worker flags. Explicit checker lists and Java TLC mode
keep their own engines. Differential mode compares the selected engine with
Java TLC. A successful Rust run must reproduce the recorded generated and
distinct counts and finish with an empty queue. Mutations must still report
the named invariant violation. Changes to either input invalidate selection.

Run `bash tools/model-check/compare.sh` to compare all skill models or pass
specific .tla files. Use a quiet host. The script copies each pair to a fresh
directory, runs the original CLI and Rust executable serially, and emits a
candidate row only for equal completed searches with at least a twofold
improvement in both wall and CPU time. The default 18-second screening limit
per command is configurable with MODEL_BENCH_SECONDS. Inspect failures and
compare end-to-end timings through the Node launcher before accepting rows.

In src/measured-models.tsv the columns are SHA-256 of source, NUL and config,
model path, generated and distinct states, then wall and CPU milliseconds for
the original CLI and the Rust binary. The timings are screening samples on
Linux x86-64. Rows with only a digest and a mutation name identify negative
controls checked separately against the original engine and Java TLC. Their
inputs are the renamed module and its mutated configuration. A zero exit on
one of these rows is always an error.
