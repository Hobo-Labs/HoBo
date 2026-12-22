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
A mismatched executable fails the check. The launcher checks the binary
digest on first use and again when the path, device, inode, size or change
time differs. It reads the measurement table once per process. Every
invocation reads the current model and config and runs a fresh checker. To
run the original engines for comparison, point XDG_CACHE_HOME at a fresh
empty directory.

The CLI and both library entry points select tlc-rs only for measured inputs
and supported single-worker flags. Explicit checker lists and Java TLC mode
keep their own engines. Differential mode compares the selected engine with
Java TLC. A successful Rust run must reproduce the recorded generated and
distinct counts and finish with an empty queue. Mutations must still report
the named invariant violation. Changes to either input invalidate selection.

Run `bash tools/model-check/compare.sh` to compare all tracked model and config pairs or pass
specific .tla files. Use a quiet host. The script copies each pair to a fresh
directory, runs the original CLI and Rust executable serially, and emits a
candidate row only for equal completed searches with at least a twofold
improvement in both wall and CPU time. The default 18-second screening limit
per command is configurable with MODEL_BENCH_SECONDS. Inspect failures and
compare end-to-end timings through the Node launcher before accepting rows.

In src/measured-models.tsv the columns are SHA-256 of source, NUL and config,
model or generating script path, generated and distinct states, then wall
and CPU milliseconds for the original CLI and the Rust binary. The timings
are screening samples on Linux x86-64. Positive models support the same
single-worker invocation with or without a metadata directory, and the
original final liveness check with fingerprint zero and a metadata directory.

For negative controls the columns are the same digest, module name,
the literal `invariant`, expected invariant name and argument count.
All use `-workers 1` and `-config <config> <source>` (five arguments).
The seven-argument form adds `-metadir <dir>` before the config. The
nine-argument form also adds `-fp 0` before the metadata directory. A different argument pattern uses the
ordinary checker. The native process must exit normally with status 12
and report exactly one violation of the recorded invariant.

For each new mutation replay the generated source and configuration with
the ordinary checker, pinned Java TLC and tlc-rs. Require the same violation
and status on all three. Compare wall and CPU times for both candidate and
original processes. Keep only cases at least twice as fast on both measures.
Rerun the caller to check any state traces it consumes.

## Selecting proof engines

The manual GitHub Actions pricing and state-machine lanes install the pinned
tools on Linux x86-64 after selecting work. Local verification uses the same
cache. A cold installation needs access to the release archives. A download
or digest failure stops installation. The state-machine lane still requires
the pinned Z3 for mixed workloads and reference checks.

The shared TypeScript proof driver uses
[measured batches](../../scripts/checks/measured-proofs.tsv) on Linux x86-64.
Columns are the batch digest, engine and benchmarking entry point.
[proofBatchKey](../../scripts/checks/proof-engine.mts) hashes the ordered list
of module basenames, source hashes, mutation environments, expectations and
failure predicates. Paths are independent of the checkout. Changed modules
and unlisted batches use the original Z3 tactic. Remeasure after changing the
shared SMT emitter or an imported helper since these are outside the key.
Explicit linear integer callers can still select Yices. Without its verified
binary the driver uses pinned Z3. Incremental Z3 changes only the final
default query and preserves bounded tactics, model requests and scope resets.

Before adding a row, record the commands sent through the backend passed to
`runProofs` with pinned Z3. Compare the original and incremental transcripts
in separate processes. For linear integer workloads also run Yices with
model production enabled and logic QF_LIA. Compare every sat and unsat answer
and require the original proof and mutation verdicts through the real driver.
Include startup and binary verification costs when selecting the faster tool.
The [provider replay](../../.agents/skills/verify-ci-provider-routing/VERIFY.md)
shows the solver commands. A different satisfying assignment can be valid.

The selection tables contain measurements only. Every execution still runs
the proof. No service, storage or wire contract changes, so Protobuf, CUE
and Pact gates do not apply to this internal TypeScript dispatch.

## Standalone SMT-LIB

Package model scripts can use `solveSmt` from `@hobo/model-check/smt` for
synchronous UTF-8 solver input. The first argument is the existing Z3
deadline in seconds or `undefined`. The second contains `input`,
`encoding: "utf8"` and optional Node timeout and output limits.

On Linux x86-64, `bash tools/model-check/install-native.sh` also installs
[cvc5 1.5.0](https://github.com/cvc5/cvc5/releases/tag/cvc5-1.5.0) using
`unzip`. The two manual model lanes use `--verification-lane` to avoid
fetching this archive for workloads that need only tlc-rs and Yices.

Each row of [measured-smt.tsv](src/measured-smt.tsv) records the SHA-256 of
the complete original UTF-8 input, selected engine and expected sequence
of sat (`s`) and unsat (`u`) answers. Every call launches a solver. A new
input or missing native tool runs the original Z3 command. The first use
of each installed binary verifies its digest. A change in file identity,
size or change time requires another check. Wrong digests, process errors,
missing answers, unknown or changed verdicts fail the check.
On Linux x86-64, a measured input must also return the recorded answers
when Z3 replaces a missing native solver. Callers check new inputs.

For new measurements capture the exact generated input including mutations.
Run Z3 with `-in`, Yices with `--incremental` or cvc5 with
`--incremental --lang=smt2`. For Yices only, expand empty push and pop
counts to one. Exclude quoted strings, model requests and custom tactics.
Require identical complete answers and improvements in wall and CPU time
before recording the input. Recheck through the package caller with an
empty XDG cache and a populated cache in separate processes. Keep formatting
and decimal conversions intact because the digest includes whitespace.

Include indirect callers when benchmarking. For example, run the four
control-plane release policy checks as well as their shared helper.
Exercise the original and mutated inputs, then compare complete script
times in both orders. Keep one-shot file checks on Z3 when loading the
dispatcher and verifying a second binary costs more than the solver saves.

The tests read the shared catalog models and the host-lease SMT input through
`repoPath` from `@hobo/repo-root`, so moving this package does not break them.

The test loads `@hobo/repo-root` from its `dist/`. Turbo builds it first; when
you start the test file with `node`, run
`pnpm run build --filter @hobo/repo-root` before it, as the `pricing-models` job
does.
