---
name: verify-build-epoch
description: Verify build timestamp validation and normalization across component and container builders.
---

# Build timestamp validation

**Property:** `parseSourceDateEpoch` rejects ambiguous, invalid, negative or out-of-range timestamps, and every builder takes only the `SourceDateEpoch` it returns, so an invalid timestamp cannot reach a builder. Accepted numeric seconds and explicit-zone timestamps yield the intended whole Unix second for the real component and container toolchains.

**Why:** A build whose timestamp depends on the host time zone, silently rolls to another date or loses numeric precision cannot reliably reproduce its declared inputs.

**Review baseline:** `e296f203a36afa4b63be7c043a34f3e4475a70b7`.

## Covered code and checks

- `packages/runtime/componentize/src/source-date-epoch.ts` parses and brands the timestamp and normalizes branded values; `src/componentize.ts` and `src/real-componentize.ts` accept only branded values. `test/source-date-epoch.type-tests.ts` proves an unparsed string does not compile as builder input. `src/index.ts` exports the parser and normalizer.
- `packages/core/commands/src/build/parse.ts` parses `SOURCE_DATE_EPOCH` when it reads the build request; `src/build/container-build.ts` uses the normalizer for both Docker and BuildKit.
- `packages/runtime/componentize/test/source-date-epoch.test.ts` exercises invalid inputs and 600 deterministically generated numeric and ISO cases. `packages/core/commands/test/build-parse.test.ts` checks that the build request refuses invalid timestamps, and `test/container-build.test.ts` checks the seconds passed to both fake container builders.

From the repository root with dependencies installed, run:

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-build-epoch
```

The runner checks models with tla-next through `scripts/lib/model-check.mts`, with no JVM, and uses Z3 4.15.4. Set `BUDGET_Z3_PYTHONPATH` to an existing `z3-solver==4.15.4.0` installation for offline runs. Python, Node and repository dependencies are required. This separate command tests seven deliberately broken scratch implementations and reruns the restored skill:

```sh
python3 .agents/skills/verify-build-epoch/mutations/full.py
```

## Model and evidence

`BuildEpoch` checks 56 states for one request: four builder lanes, two valid input categories and four invalid categories. It requires that only valid categories are accepted and the correct abstract second at toolchain invocation; an invalid build start is no longer modelled because builder inputs are branded. Its eventual-decision property assumes weak fairness for the check; it does not assert a successful build. Five weakened configurations yield counterexamples. Read every TLC result with `/statechart`; the maintained view supplies the projection. The following chart merges builder lanes and input categories; 24 same-label steps are hidden.

```mermaid
stateDiagram-v2
  s0: Build requested
  s1: Timestamp rejected
  s2: Timestamp accepted
  s3: Build starts
  [*] --> s0
  s0 --> s1: reject invalid timestamp
  s0 --> s2: accept timestamp
  s2 --> s3: start build
```

Before the fix, a local timestamp could be interpreted in the host time zone, an impossible date could roll forward, and large numeric seconds could lose precision or become infinite. Component regression tests reproduce the old acceptance and the CLI test uses a fake builder to show the gate is before execution. The scratch mutations remove each guard, change rounding, or restore the independent CLI parser. Z3 proves integer bounds and division properties for the modeled range; it also finds an overflow witness without a bound.

The model abstracts timestamp parsing into input categories and one representative second. It assumes correctly classified input, terminating validation, a trustworthy JavaScript `Date` implementation and correctly executed toolchains. It does not prove that the TypeScript parser refines the model, check every ISO string, prove IEEE floating-point operations, model external toolchain failures, or establish byte-for-byte reproducibility of the real component toolchain. Real component output has known upstream nondeterminism. The CLI test invokes fake executables, and the component test injects a fake compiler. The 600 generated examples are deterministic and do not shrink failing inputs.

## Keep in sync

Inspect changes to covered code, input formats, toolchain behavior and tests since the baseline, including uncommitted changes. Replay counterexamples against real code, rerun verification and mutations, and advance the baseline only after the model and implementation agree. Use `/maintain-formal-verification-skill` for that review.
