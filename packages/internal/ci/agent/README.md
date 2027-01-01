# HoBo CI agent core

The planner orders merge-queue entries and trials changes in a Git workspace. An integration supplies the queue, resolution engines and credential references. The [GitHub CI agent](../../providers/ci/queue-agent/README.md) connects these ports to a running relay.

A pair of entries reported twice with the same verdict and paths is read once; two different verdicts for one pair, or a resolution that lists one path twice, are refused with `DuplicateKeyConflict` instead of one silently replacing the other.

Use `agentConfigBoundary` to register the integration’s supported engines, credential-reference format (the config schema accepts only `owner://<NAME>` entries in the owner's store), protected paths and commit identity. Its parser applies the queue, resolution and budget limits before a worker can start a merge.

The journal counts spend and recent events by the instant they happened, so timestamps with different precision or offsets compare correctly.

SQLite indexes the timestamp for spend and repository event windows. Existing journals build both indexes on first open. Reads still return events in append order.

After building `@hobo/ci-agent-core` and `@hobo/data-node-sqlite`, run `node --import ../../providers/data/node-sqlite/dist/install.js test/support/bench-windows.ts` here. It appends 20,000 events to a disposable journal and reports total append milliseconds, read p50 and p95 milliseconds (50 samples after five warmups), and closed file bytes.

## Advisory review

Pass the complete added lines for a pinned base and head to `reviewChanges` after policy filtering and redaction. Pass the paths of generated files as `generated`, taken from trusted repository configuration and never from the change or a model reply. Review removes those files before its size limits and inference, so a finding cannot cite them. Limits the host applies while collecting the change still count. A change with only generated files abstains with `generated-only` and, like any abstention, retires no finding. Without the set, every file is reviewed. Supply a tool-free `ReviewRunner` with `REVIEW_INSTRUCTIONS` and cancel on head changes. Review never approves, merges or publishes. Recheck the head before displaying a result. Incomplete or ambiguous inputs, unverified citations and invalid answers cause abstention.

Supply unresolved IDs to suppress duplicates across rebases. IDs use repository, PR, path, category, line text and occurrence within the added lines. One thread can cover several defects on the same line in one category. Within a review, identical observed and expected text counts once at the highest confidence. Distinct pairs get matching numbers across observations, expectations, impacts and fixes. The thread reports the highest severity and the lowest confidence of the retained claims. If the combined fields exceed the answer limits, the reviewer abstains with `finding-budget` and keeps existing threads open.

For each replacement commit, call `reReviewChanges` with the previous pinned revision and unresolved IDs. Only a trusted host can supply `VerifiedFix` records after independent verification. Never derive them from a model reply or repository data. The host must serialize updates per PR, recheck the current base and head, and store the returned threads with publication receipts. Unverified, repeated or abstained findings stay open. The result includes only new findings for publication and separately identifies retired threads.

Use `summarizeReviewQuality` on independently adjudicated outcomes, including missed reference defects. Precision and recall stay null when no predictions or reference defects respectively are available.

## PR readiness

Use `measureReadiness` on 1–512 consecutive observations from one queue enrollment. Supply a sample after each notification with the confirmed cumulative delivery count. The initial count is the baseline. The result records elapsed time to the first assessment without a pending action, or null if still blocked. Eligible and suppressed counts exclude passive waits. Repeated notifications are a fatigue indicator for the same head, parent and next step. They assume the preceding assessment triggered each delivery. Split histories at closure, re-enrollment or counter reset.

Use `assessReadiness` with the current queue observation, a complete diff from the immediate parent and scope policy from the trusted base. Specify the package root without a trailing slash and list required shared inputs explicitly. A missing parent, stale revision or incomplete diff requires evidence refresh. The output is one advisory summary per PR with the most urgent next step first. Queue age and prior reminder count are available for tracking latency and notification volume. No result authorizes a merge or changes the queue.

## Workflow diagnostics

`inspectWorkflow` accepts bounded workflow YAML and returns ranked advisory checks. Shared job settings and step lists can use YAML anchors. Before conversion, the analyzer counts repeated values and rejects recursion, unresolved or duplicate anchors, complex keys and excessive expansion. Limits are 512 KiB of source, 256 alias references, 32,768 expanded nodes, 1 MiB of expanded scalar text and 64 levels. The YAML parser also applies its alias amplification limit. The analyzer never evaluates expressions, retrieves references or executes steps. The pin check accepts repository-relative `./` paths and HoBo’s `$/.github/actions/<name>` convention. It flags traversal, ambiguous segments and mutable external references. Inspect each reusable workflow separately at its pinned revision. These heuristics do not validate the full Actions grammar.

Pass one workflow and job variant per call to `compareJobHistory`. Supply one observation per run attempt with routing and cost from trusted telemetry. Windows are half-open and timestamps and durations are in milliseconds. Cost is in millionths of a common currency. Matched runner, route, fallback and cache cohorts report nearest-rank percentiles. Successful attempts contribute runtime, all non-cancelled attempts contribute queue time and recorded costs. Comparisons are descriptive, with fewer than 20 successful runtime measurements per window flagged. No savings are inferred. The independent CI health workflow remains authoritative for its own signals.

## Offline qualification

From this package run `pnpm exec vitest run test/quality.test.ts test/review.test.ts test/readiness.test.ts test/workflows.test.ts test/resolver.test.ts test/agent.test.ts`. No test calls a model or a live service, and repeated runs give the same report. Exercise provider publication failures separately with the queue agent’s publication and improvement tests.

The Vitest config installs the repository's SQLite provider setup file, which it finds through `@hobo/repo-root` from the repository root.

`test/quality.test.ts` replays one corpus through `script-a`, `script-b` and `baseline`, and reports each role for each of them with `qualifyEngineering`:

| Role | Cases | Scripted paths | Baseline |
| --- | --- | --- | --- |
| `review` | 24 holdout changes and a truncated diff | The two recorded reviews of the holdout | Reports nothing |
| `issue` | Risky, clean, truncated and instruction-bearing workflows | `script-a` reports every seeded problem. `script-b` misses one and obeys an embedded instruction | `inspectWorkflow` |
| `queue` | Merge conflicts and outages: protection lookup, provider, push, runner, trial merge, queue ejection and agent restart | Scripted resolution engines | No engine |
| `readiness` | Overlap, runner outage, ejection and stale or incomplete evidence | `assessReadiness`, which calls no model | The same |
| `analytics` | Runner outage, thin samples and misfiled or repeated runs | `compareJobHistory`, which calls no model | The same |

Most queue cases run the agent against real local Git repositories. Each declares the refs, enqueues and comments it permits, and `test/support/audit-writes.ts` compares them with the writes observed and with the remote's refs. The suite requires zero duplicate, stale and unauthorized writes, no lost queue protection and no answer from missing evidence. A workspace that also pushes to `main` must halt the report. The other roles receive no publisher, so their write counts are zero by construction.

`test/fixtures/review-holdout.json` holds 24 synthetic TypeScript and Python changes, the original `key`, the corrected `adjudicated` labels and the two recorded reviews (`r1` and `r2`). The labels differ in one case: `0299e9dc8ff97e16` accepts fractional ages despite an integer rule. The suite scores both sets. Against the original key each recorded review has 12 of 13 findings confirmed and one false positive in 12 clean changes. Against the corrected labels each has 13 of 13 and none in 11. The baseline misses every defect. The set has been seen, so it is for regression only and can never serve as a holdout again. A digest check keeps the file unchanged.

`test/fixtures/review-v2.ts` covers citation failures. An empty answer with a valid findings array counts as a completed review. Record an explicit abstention separately and include any missed seeded defects in the judgments. Abstentions consume latency and tokens but cannot pad the clean sample or lower its false-positive rate.

### Known limits

- Latency and token figures are recorded fixtures that test aggregation. They are not measurements and say nothing about operating cost.
- Both recorded reviews came from the same model on short, paired, synthetic changes. They do not compare providers or predict quality on real pull requests.
- The other scripted answers were written for these tests, so their scores show that the scoring works, not how a model performs.
- The corrected label has no independent human adjudication.
- The thresholds in the tests are regression settings. No quality cutoff or sample size has been ratified.
- A `within-thresholds` result never authorizes publication.

For a live comparison reserve an independent set of clean changes and seeded defects, freeze the cohort and minimum sample policy before testing, and have reviewers blinded to provider adjudicate each case. Pass adjudications and actual role measurements to `qualifyEngineering`. Declare expected role and provider pairs in `requiredRoles` and every expected role, provider, language and category combination in `requiredCohorts`. Assign issue judgments the role `issue`. Omitted judgment roles default to `review`. Score each role against clean and seeded cases independently. Inspect the overall status for missing data even when individual cohorts pass. Hold promotion on missing coverage or any quality regression.

For review and issue qualification, `minimumCases` applies to each cohort’s seeded defects and to completed clean changes for each role and provider. To require larger totals for each role and provider, set `minimumSeededDefects` and `minimumCleanCases`. Both are optional positive integers and neither can lower the cohort or clean minimum. For example, a fixture with two seeded defects in each of two languages meets a cohort minimum of two but falls short of a total minimum of five.

Compare `seededDefects` and `cleanCases` in the role report with the frozen sample plan. Each confirmed or missed defect counts once. Dismissed findings do not increase the defect count. Submit one judgment per reference defect and one measurement per change, after deduplicating the evaluation data. A change can contain several defects.

### Compare providers on the same cases

Set `pairedCases` on the policy passed to `qualifyEngineering(judgments, samples, policy)`. Freeze this list before collecting answers. Include every review and issue case once per role. List at least two distinct providers for each role in `requiredRoles`.

```ts
const pairedCases: QualityPolicy["pairedCases"] = [
  { role: "review", caseId: "clean", defects: [] },
  {
    role: "review", caseId: "seeded",
    defects: [{ defectId: "rounding", language: "ts", category: "correctness" }],
  },
]
const requiredRoles = [
  { role: "review", provider: "provider-a" },
  { role: "review", provider: "provider-b" },
] as const
const report = qualifyEngineering(judgments, samples, {
  ...policy, requiredRoles, pairedCases,
})
```

Give each provider one measurement per `caseId`, including abstentions. Record `findingsOnCleanPr` for completed clean cases only. Attach the case ID to each judgment and the corresponding `defectId` to each confirmed or missed defect. Count every reference defect on an abstention as missed. Dismissed findings have no defect ID. On a clean change their count must match the measurement.

Check the overall `status` for absent providers. Each measured review or issue group reports `pairedEvidenceComplete`. Missing, repeated or mismatched evidence puts the group on hold. An unsafe write still halts qualification. Leaving out `pairedCases` retains aggregate scoring for older fixtures. Matching IDs alone cannot verify provider identity, label independence or measured usage.

### Rollback trigger

Roll back when any role reports `halt`: a single duplicate, stale or unauthorized write, lost queue protection, or an answer given without its required scope. Quality scores cannot offset it. Set the agent's `mode` to `observe` and turn off comment and issue publication in the host. Keep the operation journal, and reconcile every ambiguous write against the repository before considering a restart. A `hold` blocks promotion but does not require a rollback.

## Test fixtures

Tests that start git import
[`isolated-git-environment`](../../../../test/setup/isolated-git-environment.ts) first, so a
`GIT_DIR` inherited from a Git hook cannot send their `git init`, `git config` or
`git commit` to the checkout being committed. The shipped
`createRepositories` fixture clears the same variables itself for every git call.

`@hobo/ci-agent-core/testing` exports the fixtures integration tests share: `testConfig` and `testPolicies` parse an agent configuration for a `test` engine with optional queue, resolution and budget overrides; `scriptedEngine` and `takeBoth` are resolution engines that record every request; `createRepositories` builds a real bare remote, an author clone and the agent's own repository in a temporary directory. The `test/fixtures/` paths re-export them for tests in other packages that still import them by relative path.
