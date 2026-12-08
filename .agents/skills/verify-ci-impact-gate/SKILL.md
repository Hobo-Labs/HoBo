---
name: verify-ci-impact-gate
description: Verify merge-group impact selection, tested PR tree reuse and shard coverage.
---

# CI impact gate

The gate retains merge-group-only checks. The workflow plans against the full
merge-group base and accepts checkpoints for complete shared lanes on the same
tested tree and base tree. Missing evidence keeps the full merge-group plan.
Shards cover the selected work exactly once.

Run the model and implementation checks from the repository root with the
pinned TLC and Z3 tools.

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-ci-impact-gate
```

- `scripts/ci/proven-tree.mts` validates the tree and the ancestry and rejects a
  delta that introduces paths outside the group diff.
- `scripts/ci/lane-checkpoints.mts` validates the same-tree, same-base and
  same-runtime binding before reusing workspace, scripts or state-machine shards.
- `scripts/checks/all-state-machines.sh` assigns selected skills to shards.
- The regression suites check source resolution with and without generated
  outputs, artifact identity, and fallback cases.

The TLA+ model enumerates three representative inputs, proof and diff
availability, and one to three shards. It checks coverage, inclusion-minimal
work, and disjoint complete assignment. Three broken configurations make TLC
report counterexamples. The implementation check enumerates the same path
subsets against the TypeScript verifier and compares shard lists from the
production shell entry point. The Z3 proof checks serial elapsed-time arithmetic
for arbitrary nonnegative work durations. Time saved must exceed added lookup
and runner wait. GitHub availability and the completeness of each lane's input
graph require evidence outside this model.

`CacheReuse` checks maximal reuse of successful, trusted records with matching
identities. A tested-tree checkpoint covers only shared work. Missing, partial,
failed, mismatched, or untrusted results require execution. The model assumes
the runner discovers every available compatible record. It does not model cache
eviction, archive lookup, provider availability, or independent lane resumption.

`WorkspaceCheckpoints` checks that tests start after one successful shared
build, use scratch outside a checkout or `.git` marker, and cannot pass through
a stale `--only` cache hit. A successful gate includes all required shards and
merge-only validation. Production conformance compares every combination of
tree, base, runner identity, trusted policy, workspace scope and passing shard
subsets. It rejects failed, cancelled, skipped, missing and duplicate results.
The native Turbo regression first demonstrates the stale cache hit, then
requires the scheduler to execute both shards concurrently against updated
build outputs. A second run injects a failed build and checks that neither
shard starts. GitHub run metadata and runner behavior are external inputs.
