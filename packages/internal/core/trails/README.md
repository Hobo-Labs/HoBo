# @hobo/trails

**HoBo Trails** — versioned, app-owned, composable continuous migration
runbooks/recipes. Platform continuous identity duals remain hands-off (zero
Bindle config); app-authored Trails cover schema/data transforms and cross-cloud
moves over junctions.

Use `executeCampDataHandover` to copy a dataset between Yard resources.
The host must hold an exclusive Camp operation lock and funding for the
approved request through completion of each call. Supply the observed source
resource and expected route generation, starting at zero. Enroll the receiver's
Ed25519 key with the source engine's native `fence.operation` port. Every reader
and writer must resolve `readCampDataAuthority` from the same durable journal.

Trails rechecks authorization at each engine call and journal write. Cutover
claims the native fence, conditionally commits the route, then checks that
route before requesting a signed receipt. The journal and engine may use
different providers. If interrupted, resume with the same Set, generation,
receiver and endpoints. An attempt that threw records `migration.Failed` and can
be resumed, so `inspectDataHandover` reports it as `running`. It reports
`blocked` once a rollback is decided or done. Leave the native fence intact for
recovery. During
soak, choose `hold`, `rollback` or `finalize`. Only finalization retires the
source.

The host's `revalidate` must reauthorize the exact producer and consumer
bindings, the Junctions and the Broker hold. It cannot recall a call that was
already dispatched. The engine's own fence and the conditional route commit
reject that stale writer. When authorization lapses under the fence, Trails does
not compensate: a delayed compensation could reach a newer Camp owner, and a
local check cannot stop it.

The guard around each engine port is a Proxy over an empty object, not over the
port. A Proxy over a frozen port throws when it returns a wrapped method. The
schema and scope are copied before the first asynchronous call, so a caller
cannot change them after the migration id is computed.

## Quick start

```ts
import {
  createContractAssertedTrailFixtures,
  defineTrail,
  TrailRunner,
  evaluateCanTrail,
  runTrailGoldenSuite,
  PLATFORM_RECIPES,
  activateIdentityContinuousFromMatching,
  createHandsOffIdentityTrail,
} from "@hobo/trails";

// Hands-off continuous identity (Matching-driven; zero authoring)
// Public surface is Trails-owned DTOs only — no @hobo/identity-core types leak.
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

const runner = new TrailRunner({ tenant: "acme", target: "staging" });
const plan = runner.plan(trail);
const result = runner.run(trail);
const golden = runTrailGoldenSuite(result, {
  bindleConfigRequired: false,
  continuousDefault: true,
});
```

## Local fixtures

```ts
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

`contracts/pacts/trails-boundary.pact.json` records what the CLI reads from the
runner. `test/trails-boundary.pact.test.ts` replays it.

## Principles

1. Continuous identity = platform recipe, Matching/policy, dual fixtures — **no Trail authoring required**.
2. App Trails = versioned schema/data/junction steps composed with platform recipes.
3. Progressive ramp via existing Harness `FeatureFlagStore`.
4. Fail-closed dual oracles + compensation; history is durable and idempotent.
5. A step already in history is skipped only while its checksum matches. A changed step fails the run with `trail history checksum mismatch for <trail>/<step>`; `TrailHistoryStore.repair()` is the approved way past it. A repaired step runs again, because its new content has not been applied.

## Data migrations (ADR-0177)

Trails composes data migrations; it does not implement a storage engine.

- **No engine is imported.** The schema-apply and dual-run ports are declared
  here as shapes. `@hobo/data-sqlite` satisfies them today; any other
  `@hobo/data-<engine>` package can. The package-boundary gate
  (`pnpm run lint:boundaries`) refuses, anywhere under `src/`, an import of an
  engine package, of a database driver (`node:sqlite`, `pg`, `mongodb`, …), or
  of `@hobo/data-eventstore-sqlite` — static, dynamic `import()`, or `require()`, and
  whether or not the package is listed only under `devDependencies`. Tests may
  import any of them.
- **One executor.** `executeDataMigration` is `@hobo/data-core`'s
  `in-place-evolve` pattern behind Trails' own types. It accepts a `policy`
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
  (`DataMigrationPlan.probes`: a violations query that returns no rows
  exactly when the phase is in effect) and records the phase as applied or
  applies it; with no probe it holds with `PHASE_OUTCOME_UNKNOWN`, and a
  re-applied phase that fails holds with `PHASE_REAPPLY_FAILED`. Neither is
  ever answered by a restore. `PhaseApplied` carries `recovered: true` when the
  probe found the phase in effect and this run did not run its statements.
  `Held` carries `failedPhase` when the port reported that phase's statements
  as failed.
- **Evidence, not rows.** A dual-run port that offers `evidence()` is judged on
  counts and digests; no row leaves the store. `snapshot()` remains for the
  simulated-fixture oracle and for ports without `evidence()`. A `dataDual` port
  replaces `dataFixture`. The runner reads it again at every data step, so the
  oracle judges the stores as they are then.
- **A computed gate.** `evaluateCanTrail` accepts a `policyVerdict` computed by
  `@hobo/data-core` over the migration's custody path. A dump file, a relaying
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
  (`data.pattern`), from the closed catalog in `@hobo/data-core`. The field stays
  absent when it is not set, so definitions without it keep their content hash.

```ts
import { evaluateCustodyPath, parseCustodyPath } from "@hobo/data-core";
import { createSqliteDataDualPort } from "@hobo/data-sqlite";
import { evaluateCanTrail, TrailRunner } from "@hobo/trails";

const verdict = evaluateCustodyPath({ path: parseCustodyPath(custody), policy, now });
const gate = evaluateCanTrail({ trail, policyVerdict: verdict });

const dual = createSqliteDataDualPort({ sourcePath, targetPath, tenant: "acme" });
const result = new TrailRunner({ tenant: "acme", target: "silo-a", dataDual: dual }).run(trail);
```

## Upgrade dry-run scope

`classifyUpgradeDryRunDecision` and `assertUpgradeScopeBoundary` help identify
requests for live execution in free-text planning notes. They use keyword
matching. The dry-run API uses its typed inputs and produces evidence for a
separate migration decision.

## Hosted upgrade rollout

`runUpgradeRollout` upgrades a fleet of hosted Yards to one release. It takes a
plan with one canary Yard, ordered waves, a soak time and, for each wave, a
maximum parallelism and a failure budget. `defineUpgradeRollout` parses the plan
against `data-models/upgrade_rollout.cue` and digests it.

```ts
import { defineUpgradeRollout, runUpgradeRollout } from "@hobo/trails";

const outcome = await runUpgradeRollout({
	plan: defineUpgradeRollout(input),
	ports: {
		lease,
		inspectYard,
		bindMigration,
		replayErasures,
		swapRelease,
		probeHealth,
		requestedHalt,
	},
	journal,
	migrationJournal,
});
```

1. Every Yard is inspected, and inspected again just before it is changed. A
   Yard already on the target release is reported as `already-upgraded` and
   nothing runs on it, if the plan's probe for the last phase of each planned
   migration shows that phase in effect. Without that probe, or when it finds
   the phase missing, the Yard is `preflight-blocked`. A canary that is
   `already-upgraded` is probed once, and an unhealthy one halts the rollout as
   `canary-failed` without being rolled back. Any other Yard is `preflight-blocked`, with a reason for each
   refusal, unless its contract is supported, its upgrade path is supported, it
   is a hosted or self-hosted Yard, and its previous release can be restored. A
   Yard with migrations also needs a satisfied backup and a snapshot reference.
   A blocked canary halts the rollout before any Yard changes.
2. On each Yard, every migration runs through `executeDataMigration`, then the
   release is swapped and probed. A migration that reports `contract-blocked`
   before the swap runs its contract phase after it. The controller asks the
   compatibility gate again every 30 seconds for up to 15 minutes, then fails
   the Yard. A halt with `upgradedYardsOnHalt: "roll-back"` ends that wait early
   and returns the Yard. With `"keep"` no other Yard starts and this one
   finishes, so the halt itself does not discard its writes.
3. A stage that upgraded a Yard soaks and is probed again before the next stage
   starts. The canary has no failure budget. A Yard blocked at preflight does
   not count against a wave's budget. An operator halt is checked when a run
   starts, before each Yard, before each contract retry and at least every 15
   seconds of a soak, the last one included.
4. A failed Yard returns to its previous release, and its migrations are
   restored newest first, with `replayErasures` called after each restore. Once
   one migration is restored, every older one is restored after it, because a
   newer snapshot contains the older migration's changes. With
   `upgradedYardsOnHalt: "roll-back"`, a halt also returns the upgraded Yards,
   newest first. `"keep"` leaves them on the new release. Every Yard is
   inspected before it is returned, so `inspectYard` must also work while a
   release is down. See [Release changed by hand](#release-changed-by-hand).

A restore replaces the migrated tables with their snapshot, so writes made
after the snapshot are lost. That window opens at the snapshot and closes when a
run returns `completed` or `incomplete`. It covers every soak and stage in
between, and it stays open after a crash or a rejected run, because the next run
still rolls back what that one upgraded. Rerun soon after either. Stop or
capture writes for the window, or choose `"keep"`, if they must survive. A Yard
that fails is restored under either choice.

| Outcome | Meaning |
|---|---|
| `completed` | Every Yard is on the target release |
| `incomplete` | Nothing halted the rollout, but at least one Yard is not on the target release |
| `halted` | The rollout stopped and at least one Yard kept the new release, or no Yard changed |
| `rolled-back` | The rollout stopped and every Yard it changed is back on its previous release |
| `needs-operator` | At least one Yard could not be returned safely |
| `superseded` | Another controller took over after this one's lease lapsed |

An `incomplete` rollout with `preflight-blocked` Yards stays open. Run the same
plan again to inspect and upgrade them, or request a halt and run it once more to
close it. Yards upgraded before a run returned `incomplete` are settled. A later
halt or failure keeps them on the target release, and their `reasons` say so. A
Yard is `needs-operator` when its
release or data rollback fails, when the previous release is unhealthy
afterwards, when the executor held a migration, when its release was changed by
hand, or when an operator abandoned it. That also halts the rollout.
Such a Yard is never reported as rolled back.

### Run one controller at a time

`lease` must grant one callback at a time for a rollout id, across processes,
and hold it until the callback settles. It must reject when another controller
holds it. A PostgreSQL session advisory lock does this. A second controller is
refused while the first is alive. Use one rollout at a time for each Yard, since
the lease covers only one rollout id.

If a lease lapses early, the next controller claims the rollout journal. The
earlier one checks that claim before every phase, snapshot, restore, release
swap and migration-journal append, and stops with `superseded`. A call already
in progress when the lease lapses is not cancelled, and the next controller
could then apply the same phase again. Do not let a lease expire while its
holder may still be working.

`journal.count` returns the number of facts stored for a rollout id, as a
JavaScript number: `count(*)` arrives from `pg` as a string. It is the
check described above, so it runs before every change and must read the current
value. `journal.load` reads the whole stream once, when a run starts, and again
only after a failed append.

`swapRelease` must be idempotent by `operationKey`. A swap with a `:rollback`
key can arrive when the Yard is already on `toRelease`, because the upgrade swap
before it never took effect. It must then succeed.

The controller sets no timeouts. Every port must bound its own calls, or one
that never answers holds the lease and the rollout. A halt check that keeps
failing when a run starts rejects the run, even if the rollout already halted,
because it could be asking to abandon a Yard.

### Resume after an error

Each transition is appended to `journal` as an `upgrade-rollout.*` fact before
the controller moves on. Run the same plan again after a crash or a rejected
run: finished Yards are not repeated and the rest of a soak is waited out. Give
each migration probes so that a phase interrupted by a crash can be settled. The
same rollout id with another plan is refused with `PLAN_MISMATCH`.

`probeHealth` returns `healthy: false` for a release that is down, and throws
only when it could not find out. The controller calls `probeHealth`,
`requestedHalt`, `replayErasures` and the inspection of a started Yard before it
changes it up to five times, 5 seconds apart. When one keeps failing, or
`bindMigration` fails, that Yard is left as it is and the run rejects at the
end. Before that, the other Yards that already started are settled, those of
later waves included, and rolled back if the rollout halted. No further Yard of
the wave starts once such errors and failed Yards exceed its budget, and no
later wave starts a Yard. A journal error or a lost lease stops the run at once.

When erasures cannot be replayed after a restore, the run rejects with
`ERASURES_NOT_REPLAYED`. Rows erased since the snapshot are then live again.
Running the plan again repeats the restore and the replay. A crash between the
two leaves the same state, so rerun promptly. If a restore itself does not
report success, the Yard's reason says that such rows may be live.

Reasons carry an error's name and code, never its message, which can quote data.
Log the full error in the port that threw it. For `snapshot-refused` that is the
schema port that `bindMigration` returned.

### Yard that stays unreachable

A run that ends with an error while started Yards are unsettled rejects with
`UpgradeRolloutUnsettledError`. Its `yards` and message name each of those Yards
with its reasons, its `code` is `YARDS_UNSETTLED` or `ERASURES_NOT_REPLAYED`, and
its `cause` is the port's error, or an `AggregateError` of several. The reason is
also journaled as `upgrade-rollout.YardUnsettled`. A journal error is thrown as
it is. The next run names the Yards.

The rollout stays open. Repair the Yard and run the same plan again to complete
it. If the Yard cannot be repaired, let `requestedHalt` name it and run again:

```ts
requestedHalt: () => ({ reason: "host lost", abandonYards: ["yard-b"] }),
```

`abandonYards` is read when a run starts, also after a halt was decided. Each
started Yard it names becomes `needs-operator` and no port is called for it. The
other Yards are settled as for any halt, and the rollout closes as
`needs-operator`. Its `reasons` keep the last recorded error, which says if
erased rows are live again. The Yard keeps whatever release, half-applied
migration and snapshots it had, so repair or delete it by hand. A Yard that is
not started, was kept, or was already returned is not affected.

### Release changed by hand

A started Yard is inspected when a run resumes, and again before the resumed run
changes it or any run returns it. The journal says which release to expect: the
previous one before the swap, the target after it, either while a swap is
unconfirmed. Any other release makes the Yard `needs-operator`, halts the rollout
and is named in `reasons`. The controller does not swap that Yard or restore its
data. Decide by hand which release and schema it should have. The rollout id is
closed, so upgrade it under a new one.

An upgraded Yard that cannot be inspected when a run resumes does not stop the
run. The outcome keeps it `upgraded` and adds the inspection failure to its
`reasons`. A Yard that a run left `upgraded` when it returned `incomplete` is
settled and not checked again. A release changed while a run works on the Yard is
found only by a health probe, a rollback or the next run.

### Migration streams and snapshots

Each migration has its own `migration.*` stream in `migrationJournal`, named
`upgrade-rollout:<rollout>:<yard>:<migration>`. A migration that completed and
was later rolled back still ends in `migration.CutOver` there. Its restore is in
the stream with the `:rollback` suffix, which ends in `migration.RolledBack`.
Read both to learn the state of the data.

The rollout never drops a snapshot. The outcome lists each migration's
`snapshot`, which can hold rows that were erased after it was taken. The operator
who closes the rollout must drop them once no rollback is needed, with
`dropSchemaSnapshot(ref)` for `@hobo/data-postgres`, and within the time allowed
for erasing data. After a crash or a rejected run, a snapshot can exist that the
outcome does not list, because it was taken before its fact was journaled. Check
the engine's own snapshot registry on each Yard as well.

`test/upgrade-rollout.test.ts` covers the state machine, including a crash at
every journal write and a takeover inside a phase.
`test/upgrade-rollout-live.test.ts` runs the controller over disposable
PostgreSQL databases when `HOBO_TEST_POSTGRES_URL` is set. Each test drops its own
databases as it finishes: the first `DROP DATABASE` makes the server flush every
file written so far, so one drop at the end would pay for all of them. In both, the release
swap and health probe are test ports. No hosting provider is driven.
`test/upgrade-rollout-ports.test-d.ts`, checked by `typecheck`, requires the
lease, the erasure replay and the journal count.
The package `typecheck` covers every file under `test/`.

## Controller update recovery

Use `controllerUpdateDigest` and `reconcileController` from `@hobo/trails/recovery` on the host that owns the controller. Supply the existing dry-run request, independently pinned target artifact, exact source and target schema IDs, and evidence of whether the old binary can read the new schema. Review the digest before applying it. Run with an authorized installer under the controller's exclusive maintenance lease. Its migration and switch ports must fence the expected predecessor and deduplicate by operation key. Keep the absolute checkpoint directory on reliable owner-only storage, outside the replaceable release directory.

Run the same request after interruption. The checkpoint stores the reviewed dry-run digest, release versions, schema boundary and rollback artifact. A previously started migration without the expected resulting schema stops for an isolated, validated restore. An interrupted binary switch reconciles against the actual installed version. Reconnect to verify both schedules and automation. A previously disconnected controller reports their status as unknown. Use the separate rollback action only for an authorized binary rollback. The operation never restores the database or redeploys workloads. Keep checkpoints until the independent restore and audit retention periods expire.

The package typecheck and `test/controller.test.ts` cover the installer contract, interrupted updates and live loopback workload reads. Checkpoints are private local filesystem receipts for the existing upgrade evidence. No provider RPC or database migration strategy is inferred.

`test/restart.test.ts` kills a child process mid-update; it loads the repository's TypeScript loader and SQLite provider setup through `repoPath` from `@hobo/repo-root`, as the package Vitest config does for its setup file.

## Scheduled application backup and restore

Use `scheduledBackups` from `@hobo/trails/recovery` with separate absolute vault and drill paths on private local filesystems. Assign each tenant/application pair its own ID, immutable owner-store key reference and independently backed-up destination. The resolver supplies the authorized AES-256 key in memory. Retain key versions as long as their snapshots. Never put credentials in the captured files. Keep the vault out of the source tree and schedule one owner for each partition.

Call `tick(capture)` from the scheduler with a millisecond clock. The callback must return one consistent point, including the database snapshot and attachment files relative to its root. Use a committed, quiesced database or a provider snapshot, never a live database without its journal. This adapter accepts up to 4,096 files in a 64 MiB frame. Monitor missed interval warnings, failed owner-store resolution and RPO/RTO misses. A due capture is sealed with AES-GCM using a fresh nonce and authenticated artifact identity. A fresh read through the application must succeed before pruning older points. A failed drill preserves the previous inventory. Monitor the vault independently after process or disk failures and retain separate immutable offline copies for disaster recovery.

`inventory()` lists stored objects by point and byte count. `drill(point)` authenticates, restores into a unique directory, checks each file and calls the application verifier before removing the drill. `restore(point)` retains that verified target for a separately authorized switch. Its caller owns target cleanup. The typecheck and `test/snapshot.test.ts` exercise the binary frame, corruption refusals, key access, fake-clock scheduler, SQLite receipt reads, attachment checksums and recovery objectives. This local format carries file bytes and relative paths. It does not carry a controller or authorize provider access.

## Rehearse an application move

Call `assessMove` from `@hobo/trails/recovery` with the reviewed application and route SHA-256 hex digests, snapshot digest, both hosting identities, schema compatibility, resource inventory and cost limits. Compute the snapshot digest over the exact `encodeSnapshot` bytes. Egress uses decimal GB and overlap uses hours, both rounded up independently to integral millionths of a dollar. Unknown sizes or rates block approval. The estimate excludes steady-state service charges and unchanged external services.

After independent owner approval, pass the digest to `rehearseMove` with the same request, backup `open(point)` callback, isolated scratch area, an application read verifier and a millisecond clock. This opens and checks a copy, runs the read and removes only that scratch target. Rehearsal leaves the source writable and makes no routing changes. The reported downtime estimate assumes the same throughput and at most one extra DNS TTL. Rehearse again if the manifest, target, route, snapshot, budget or schema changes. Abort before the first destination write if reconciliation is unavailable.

The package typecheck and `test/rehearsal.test.ts` exercise three source assessments, a SQLite plus file rehearsal, cost rounding and approval invalidation. The assessment is an in-process projection over the application and backup contracts.

## Local cutover with one writer

Create `localMoveAuthority` from `@hobo/trails/recovery` on the operator host with separate canonical directories for the authority, source and targets. Use a private, local filesystem with exclusive creation and durable hard links. Every writer, including the scheduler, must execute through the same authority's `withWriter` and finish all writes before returning. Never cache the resolved route. Reads resolve `route()` on each request. Fail closed on a busy writer and retry the request with its idempotency key. The authority cannot fence direct filesystem access or remote hosts.

Have the owner approve `confirmation(proof)` over the current paths and successful rehearsal before `cutover`. The authority fences mutations, drains the queue, captures all final bytes including the post-rehearsal delta, checks transfer and budget bounds and reconciles the target hash. Configure the read probe to exercise the target at 1%, 10% and 100% read load. Only then does an atomic activation marker direct both writing and scheduling to the new target. The result records transfer bytes, elapsed and fenced milliseconds and modeled costs. It assumes quoted rates for this local drill, with no provider invoice.

A failure before activation keeps the source authoritative and verifies it. After activation or any uncertain return, reconcile the target's commits before any reverse move. A reconciliation marker blocks subsequent access through this authority. A process crash leaving a writer lock also fails closed. Isolate the previous writer, inspect activation, compare the two stores and prove continuity before an operator clears a stale lock or authorizes the next authority. The source and any staged target require independent disposal approval.

The package typecheck and `test/cutover.test.ts` exercise a SQLite and attachment drill, competing writer refusals, a failed traffic probe and a failure after a destination write.

## Recover an app without a controller

`exportApplication` from `@hobo/trails/recovery` accepts an approved semantic version, pinned web and worker bytes and the files from a verified snapshot. Pin SHA-256 hex digests of both artifacts and the exact `encodeSnapshot` frame. Use only neutral binding labels. Resolve unsupported features before approval. This profile supports an offline SQLite snapshot with ordinary attachments and a separately supplied runtime. The whole frame must fit in 64 MiB.

Supply a scanner for credentials and identifying data across the complete cleartext, an independent AES-256 key from the owner store and the registry's JWT signing implementation. The bundle contains an encrypted manifest, dependency map, manual steps, programs and data. Its separate signature covers the encrypted digest with an application-specific audience and no grants. Store the approved profile, issuer and trusted public keys independently. Keep key material outside the bundle. Renew the export before signature expiry.

On a clean host call `recoverApplication` with the retained profile, evidence, current time, trusted keys and a private destination parent. Reauthorize the key and each named binding. Start the pinned artifacts in an isolated owner-approved runtime and check HTTP, worker completion and stored records in the probe. A successful call returns the target directory, version, manifest and elapsed milliseconds. Keep the original app online until a separate traffic decision. The package typecheck and `test/portable.test.ts` exercise this profile using disposable HTTP, SQLite and attachment reads, canary scanning, rejected credentials and corruption. This operation transfers neither controller ownership nor external permissions.

## Serialize recovery and restart safely

Provide `lease: withSqliteLease` from `@hobo/data-sqlite` on the trusted controller installer and the backup scheduler access object. Configure the filesystem SQLite provider first. The lease port must grant one callback at a time, including across processes, and hold the lock until its promise settles. Use one controller directory per installation and one canonical private vault per application. All callers must agree on these paths. Keep the lease files on local storage with working SQLite locks. Never remove or replace an open lease file. Do not run older clients concurrently.

A controller update and its reversal share a dedicated lease. After an interrupted process, reacquire it, inspect the durable steps and observe the installed version and schema. A completed switch can be acknowledged without applying it twice. Keep the original operation IDs until reconciliation. If the migration outcome is unknown, verify a compatible restore in isolation before reconnecting. Releasing a local lease cannot cancel a remote operation that outlives its caller. The installer must reconcile such requests by operation ID.

All ticks for one application use the same vault lease. Reserve `.pending` objects in the vault and `.scheduled-*` verification directories in scratch for the scheduler. A due snapshot remains private until successful readback and an application probe. A same-directory rename publishes the verified object and the parent directory is flushed before retention. Restart with the same vault, scratch and key reference to discard interrupted work. The previous verified point stays available. Manual recovery directories are independent. The package typecheck, contention checks in the controller and snapshot tests and `test/restart.test.ts` exercise competing calls and abrupt subprocess exits.

Use absolute canonical recovery directories below the filesystem root. A
symlinked parent, a trailing separator, an alias or a shared scratch and
vault directory is refused. Reserve the paths for the current owner.

Opening an encrypted backup takes the same per-application lease as a
scheduled retention pass. If another operation holds the lease, retry after
it completes. Once the archive is authenticated and copied into memory, a
restore releases the lease before materializing files. A failed clock read
or a backwards jump after verification removes the unclaimed plaintext
target. A successful restore leaves the verified target with its caller.

Run `pnpm exec vitest run test/retention-boundary.test.ts` in this package
to check key resolution under contention, cleanup during clock failures,
and path isolation.

Its Vitest configs import the shared settings from the root `vitest.config.ts`
or `vitest.core.config.ts`, never from the repository's `scripts/` through `../`.
The shared `builtWorkspaceModule` rule lets Node load compiled workspace
dependencies directly while Vite transforms source and tests.
