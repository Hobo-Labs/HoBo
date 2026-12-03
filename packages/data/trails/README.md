# @hobo/trails

**HoBo Trails** — versioned, app-owned, composable continuous migration
runbooks/recipes. Platform continuous identity duals remain hands-off (zero
Bindle config); app-authored Trails cover schema/data transforms and cross-cloud
moves over junctions.

## Quick start

```ts
import {
  defineTrail,
  TrailRunner,
  evaluateCanTrail,
  runTrailGoldenSuite,
  PLATFORM_RECIPES,
} from "@hobo/trails";
import {
  activateIdentityContinuousFromMatching,
  createHandsOffIdentityTrail,
  createProgressiveFlagPort,
  identityTrailPort,
} from "@hobo/identity";

// Hands-off continuous identity (Matching-driven; zero authoring)
// Public surface is Trails-owned DTOs only — no @hobo/identity types leak.
const id = createHandsOffIdentityTrail({ tenant: "acme" });
activateIdentityContinuousFromMatching({ handle: id });

// App-authored data Trail composed with platform recipes
const trail = defineTrail({
  id: "app.checkout.migrate",
  version: "2026.07.27.1",
  recipeList: [PLATFORM_RECIPES.IdentityContinuous, PLATFORM_RECIPES.ValidationOracle],
  steps: [
    {
      id: "schema-v1",
      kind: "schema",
      schema: { mode: "expand-contract", version: "1" },
      progressive: true,
    },
    {
      id: "data-dual",
      kind: "continuous-dual-data",
      dependsOn: ["schema-v1"],
      data: {
        mode: "cdc-dual",
        transformId: "checkout.backfill",
        checksum: "sha256:" + "a".repeat(64),
      },
    },
  ],
});

const runner = new TrailRunner({
  tenant: "acme",
  target: "staging",
  identity: identityTrailPort,
  flags: createProgressiveFlagPort(() => new Date().toISOString()),
});
const plan = runner.plan(trail);
const result = runner.run(trail);
const golden = runTrailGoldenSuite(result, {
  bindleConfigRequired: false,
  continuousDefault: true,
});
```

## Local fixtures

```ts
import { createContractAssertedTrailFixtures } from "@hobo/identity";

const fx = createContractAssertedTrailFixtures({ tenant: "local" });
// fx.fidelity === "simulated"
fx.runner.run(fx.appTrail);
fx.identity; // hands-off continuous identity handle
```

## CLI

```
hobo trails status
hobo trails plan
hobo trails inspect <id>
```

## Principles

1. Continuous identity = platform recipe, Matching/policy, dual fixtures — **no Trail authoring required**.
2. App Trails = versioned schema/data/junction steps composed with platform recipes.
3. Progressive ramp through a `ProgressiveFlagPort`; `@hobo/identity` backs it with the Harness `FeatureFlagStore`.
4. Fail-closed dual oracles + compensation; history is durable and idempotent.
5. Trails imports no identity or data-engine package. Identity continuity runs through the `IdentityTrailPort` a host supplies (`@hobo/identity` exports `identityTrailPort`); a runner without one refuses an `identity-continuous` step with `identity-trail-port-required`.

## Data migrations (ADR-0177)

Trails composes data migrations; it does not implement a storage engine.

- **No engine is imported.** The dual-run port is declared here as a shape.
  `@hobo/data-sqlite` satisfies it today; any other `@hobo/data-<engine>`
  package can. The package-boundary gate
  (`pnpm run lint:boundaries`) refuses, anywhere under `src/`, an import of an
  engine package, of a database driver (`node:sqlite`, `pg`, `mongodb`, …), or
  of `@hobo/storage-sqlite` — static, dynamic `import()`, or `require()`, and
  whether or not the package is listed only under `devDependencies`. Tests may
  import any of them.
- **One executor.** Schema migrations run on `@hobo/data-core`'s
  `runInPlaceEvolve`, the `in-place-evolve` pattern. It accepts a `policy`
  callback — recomputed before every phase, a negative verdict holds the
  migration at its last safe state — and a `replayErasures` callback, called
  after every restore so a rollback cannot resurrect an erased subject.
- **Every phase is write-ahead.** The fact ladder is `Planned`,
  `SnapshotTaken`, then for each of expand, backfill and contract a
  `PhaseIntended` followed by its `PhaseApplied`, with `Verified` after
  backfill and after contract, and `CutOver`. `PhaseIntended` is journaled
  before the statements run. A run that finds an intent with no
  `PhaseApplied` after it — the process died in between, and the application
  has been writing since — neither runs the statements again on a guess nor
  restores the snapshot. It asks the plan's probe for that phase
  (`InPlaceEvolvePlan.probes`: a violations query that returns no rows
  exactly when the phase is in effect) and records the phase as applied or
  applies it; with no probe it holds with `PHASE_OUTCOME_UNKNOWN`, and a
  re-applied phase that fails holds with `PHASE_REAPPLY_FAILED`. Neither is
  ever answered by a restore.
- **Evidence, not rows.** A dual-run port that offers `evidence()` is judged on
  counts and digests; no row leaves the store. `snapshot()` remains for the
  simulated-fixture oracle.
- **A computed gate.** `evaluateCanTrail` accepts a `policyVerdict` computed by
  `@hobo/data-core` over the migration's custody path, and the
  `requiredCustodyRoles` catalog that says which custody roles each named
  pattern creates. A verdict over a step that names a pattern is denied when no
  catalog is supplied. A dump file, a relaying
  runner, or a rollback snapshot in the wrong place blocks the trail and is
  named in the reason. The gate is a conjunction and fails closed: the trail is
  denied when `policyAllows` is `false`, or `residencyConflict` is `true`, or
  the verdict is negative or carries a finding. A passing verdict does not lift
  a denial stated beside it, and the booleans alone still work when no verdict
  is supplied. A verdict that is not the record
  `data-models/migration.cue` pins (`ok`, a `findings` list, a `sha256:`
  `custodyDigest`) blocks the trail with a `policy-denied` reason; it neither
  throws nor passes. Each reason code appears once, with every cause in its
  message.
- **Patterns.** A data step may name the migration pattern it realizes
  (`data.pattern`), from the closed catalog in `@hobo/data-core`.

```ts
import {
  evaluateCustodyPath,
  parseCustodyPath,
  requiredCustodyRoles,
} from "@hobo/data-core";
import { createSqliteDataDualPort } from "@hobo/data-sqlite";
import { evaluateCanTrail, TrailRunner } from "@hobo/trails";

const verdict = evaluateCustodyPath({ path: parseCustodyPath(custody), policy, now });
const gate = evaluateCanTrail({
  trail,
  policyVerdict: verdict,
  requiredCustodyRoles: (pattern) => requiredCustodyRoles({ pattern }),
});

const dual = createSqliteDataDualPort({ sourcePath, targetPath, tenant: "acme" });
const result = new TrailRunner({ tenant: "acme", target: "silo-a", dataDual: dual }).run(trail);
```
