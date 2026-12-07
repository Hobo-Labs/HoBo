---
name: verify-status-site-preflight
description: Verify status-site slug validation completes before filesystem changes.
---

# Status-site batch preflight

**Property:** If any page slug is malformed or duplicated, `writeStatusSite` rejects the batch before creating the site root or changing existing files. All slugs are validated before writing a valid batch.

**Why:** A request rejected by validation should not leave some pages updated and others unchanged.

**Review baseline:** `d55f4edcc9371648fc8f197a87e196c7c1113ff4`.

## Covered code and checks

- `packages/observability/status-page/src/site.ts` resolves and validates slugs, detects duplicates and writes static site files.
- `packages/observability/status-page/test/site-preflight.test.ts` checks a duplicate after valid pages, a malformed later slug with an existing sentinel, and 28 generated duplicate positions. `test/site.test.ts` covers valid site output and the existing slug rules.

From the repository root with dependencies installed, run:

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-status-site-preflight
```

The runner checks models with tla-next through `scripts/lib/model-check.mts`, with no JVM, and uses Z3 4.15.4. Set `BUDGET_Z3_PYTHONPATH` to an existing `z3-solver==4.15.4.0` installation for offline runs. Python, Node and the repository dependencies are required. This separate command runs four deliberately broken scratch implementations through the full skill and reruns the restored code:

```sh
python3 .agents/skills/verify-status-site-preflight/mutations/full.py
```

## Model and evidence

`StatusSitePreflight` checks 11 states and 19 steps for a two-page batch with no error or a first invalid entry at either position. It checks that invalid batches do not touch the filesystem and that any write follows a complete scan. Its four-state projection has three arrows and hides 15 same-label steps, including intermediate validation and writes. Read every TLC result with `/statechart`; the maintained view supplies the projection.

```mermaid
stateDiagram-v2
  s0: Validate all page slugs
  s1: Batch rejected without writes
  s2: Write validated pages
  s3: Site written
  [*] --> s0
  s0 --> s1: validate next slug
  s0 --> s2: finish validation
  s2 --> s3: write page
```

Previously, the writer could create the root and write earlier pages before rejecting a duplicate or malformed later slug. Real-code tests reproduce both paths. Three weakened TLC configurations yield counterexamples; four real-code mutations exercise invalid-slug and duplicate checks, early root creation and lazy validation. Z3 proves that a successful complete abstract scan cannot contain an invalid entry for any positive batch size; this does not prove TypeScript refinement.

The model abstracts slug parsing into a valid or invalid position and bounds the batch to two pages; implementation tests also exercise larger batches and existing files. This is a validation barrier, not a filesystem transaction: an I/O error, process interruption or concurrent writer after validation can leave partial output. Filesystem semantics, rendering, publication authorization and arbitrary JavaScript callbacks are outside the model.

## Keep in sync

Inspect changes to covered code, slug contracts and tests since the baseline, including uncommitted changes. Replay counterexamples against real code, rerun verification and mutations, and advance the baseline only after the model and implementation agree. Use `/maintain-formal-verification-skill` for that review.
