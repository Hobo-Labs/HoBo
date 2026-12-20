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
