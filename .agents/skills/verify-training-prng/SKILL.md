---
name: verify-training-prng
description: Verify seeded training generator input validation, replay and abstract 32-bit arithmetic.
---

# Training seeded generator

**Property:** The generator accepts only unsigned 32-bit integer seeds, and `nextInt` accepts only a `PositiveSafeInteger`, which only `positiveSafeInteger` can build, so an invalid bound cannot reach the stream. Valid draws follow the same deterministic splitmix32 trajectory for the same seed and call sequence.

**Why:** Silent seed coercion and state changes during failed calls can make a recorded training run replay a different proposal trajectory.

**Review baseline:** `783afc988b682ee6de6bf97df6ada2b4bba5a14b`.

## Covered code and checks

- `packages/training/core/src/prng.ts` validates seeds, brands bounds, advances the 32-bit state, mixes each word and implements bounded draws. `src/optimizer.ts` uses the generator to make proposals.
- `packages/training/core/test/prng-contract.test.ts` checks invalid seeds and bounds, fixed splitmix32 output vectors for three seeds, and generated sequences for 100 seeds and six bounds. `test/optimizer.test.ts` checks replay at the optimizer level.

The related [trace sink skill](../verify-training-trace-sink/SKILL.md) checks snapshots and draining of optimizer traces.

The related [optimizer config skill](../verify-training-config/SKILL.md) checks count bounds and abstract loop progress.

The related [selection skill](../verify-training-selection/SKILL.md) checks reward admission and keep-best behavior.

The related [trace commit skill](../verify-training-trace-commit/SKILL.md) checks when a run publishes its trace batch.

From the repository root with dependencies installed, run:

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-training-prng
```

The runner checks models with tla-next through `scripts/lib/model-check.mts`, with no JVM, and uses Z3 4.15.4. Set `BUDGET_Z3_PYTHONPATH` to an existing `z3-solver==4.15.4.0` installation for offline runs. Python, Node and the repository dependencies are required. This separate command runs eight deliberately broken scratch implementations through the full skill and reruns the restored code:

```sh
python3 .agents/skills/verify-training-prng/mutations/full.py
```

## Model and evidence

`TrainingPrng` checks 28 states and 56 steps for valid and invalid seeds, a four-state abstract generator and up to three draws. It requires invalid seeds to be refused. Its three-state projection has two arrows and hides the draw steps. `test/prng.type-tests.ts` proves that an unbranded bound does not compile, so the model no longer explores invalid bounds. Read every TLC result with `/statechart`; the maintained view supplies the projection.

```mermaid
stateDiagram-v2
  s0: Seed supplied
  s1: Invalid seed refused
  s2: Generator ready
  [*] --> s0
  s0 --> s1: validate seed
  s0 --> s2: validate seed
```

Previously, invalid numeric seeds and bounds were silently coerced or accepted. Real-code tests reproduce the failures. One weakened TLC configuration yields a counterexample; eight real-code mutations exercise seed and bound guards, the state step, mixing and scaling. Z3 proves that the abstract 32-bit increment has a full `2^32` state cycle and that each bit-mixing multiplication and xor shift has a 32-bit inverse. It also checks real-number product bounds for positive bounds. These are mathematical results under the stated bit-vector and real arithmetic semantics, not a proof of TypeScript or floating-point refinement.

The state-machine model uses four states and three draws rather than all 32-bit states and arbitrary executions; the bit-vector obligations address separate arithmetic properties. Implementation tests sample inputs and pin vectors, but do not prove every JavaScript result or optimizer trajectory. `nextInt` scales one of `2^32` possible draws; it makes no unbiased-sampling guarantee, and bounds above `2^32` have unreachable values. Invalid direct API inputs that were previously coerced now throw.

## Keep in sync

Inspect changes to covered code, generator contracts and tests since the baseline, including uncommitted changes. Replay counterexamples against real code, rerun verification and mutations, and advance the baseline only after the model and implementation agree. Use `/maintain-formal-verification-skill` for that review.
