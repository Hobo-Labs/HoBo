import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

type Edit = { file: 'route-runner.mts' | 'runner-routing.mts' | 'pool-routing.mts' | 'pick-job.mts' | 'pool-authorization.ts'; find: string; replace: string };
type Row = { id: string; pr: string; bug: string; edits: Edit[] };

const unprovenZero: Edit[] = [
  { file: 'pool-routing.mts', find: '\t\tobservation.health === "unproven" &&\n\t\tusableSlots(observation.idleOnPage ?? 0) > 0\n\t)\n\t\treturn "proven";', replace: '\t\tfalse\n\t)\n\t\treturn "proven";' },
  { file: 'pool-routing.mts', find: '\treturn Number.isFinite(share) &&', replace: '\tif (observation.health === "unproven") return "excluded";\n\treturn Number.isFinite(share) &&' },
];
const byId: Edit[] = [
  { file: 'pool-routing.mts', find: '\t\tconst seen = merged.get(observation.label);\n\t\tmerged.set(\n\t\t\tobservation.label,', replace: '\t\tconst seen = merged.get(observation.id);\n\t\tmerged.set(\n\t\t\tobservation.id,' },
];

export const REGRESSIONS: Row[] = [
  { id: 'R01', pr: '#1824', bug: 'runs sent to a fleet no runner was seen taking a job from', edits: [{ file: 'route-runner.mts', find: 'return load.recentPickups > 0 && !refusingJobs(load, limits);', replace: 'return !refusingJobs(load, limits);' }] },
  { id: 'R02', pr: '#1824', bug: 'a fleet that took minutes to pick a job up still looked available', edits: [{ file: 'route-runner.mts', find: '\t\tload.slowestRecentPickupSeconds >= limits.maxWaitSeconds ||\n', replace: '' }] },
  { id: 'R03', pr: '#1987', bug: 'no fallback when the fleet stopped taking jobs but few were queued', edits: [{ file: 'route-runner.mts', find: '\t\tload.oldestWaitSeconds >= limits.maxWaitSeconds ||\n', replace: '' }] },
  { id: 'R04', pr: '#1804', bug: 'stale held jobs (queued for days) kept a label refused forever', edits: [{ file: 'route-runner.mts', find: '\t\t.filter((wait) => wait < STALE_WAIT_SECONDS);', replace: '\t\t.filter(() => true);' }] },
  { id: 'R05', pr: '#3363', bug: 'phantom in-flight drains: finished jobs counted as running, so pools looked full', edits: [{ file: 'route-runner.mts', find: '\t\t\tjob.startedAtMs !== undefined &&\n\t\t\tjob.finished !== true,\n\t).length;', replace: '\t\t\tjob.startedAtMs !== undefined,\n\t).length;' }] },
  { id: 'R06', pr: '#3369', bug: 'runs kept going to a pool with a job stranded past the limit', edits: [{ file: 'pool-routing.mts', find: 'if (stuckWaiting > 0 || abandonedSinceLastPickup) return down;', replace: 'if (abandonedSinceLastPickup) return down;' }] },
  { id: 'R07', pr: '#3391', bug: 'merge groups routed to Boat ref-* runners that failed at setup, and were evicted', edits: [{ file: 'pool-routing.mts', find: 'if (refusedSinceLastSustained >= FAILED_AT_START_LIMIT) return down;', replace: 'if (refusedSinceLastSustained >= Number.MAX_SAFE_INTEGER) return down;' }] },
  { id: 'R08', pr: '#3391', bug: 'idle Boat ref-* runners that failed at setup kept being chosen', edits: [{ file: 'pool-routing.mts', find: 'if (observation.health === "down") return "excluded";', replace: 'if (observation.health === "down") return (observation.idleOnPage ?? 0) > 0 ? "proven" : "excluded";' }] },
  { id: 'R09', pr: '4b6fabb07', bug: 'an obsolete boat route selected a failing Boat pool', edits: [{ file: 'route-runner.mts', find: 'export const ROUTE_MODES = ["auto", "fleet", "local", "github"] as const;', replace: 'export const ROUTE_MODES = [\n\t"auto",\n\t"fleet",\n\t"local",\n\t"github",\n\t"boat",\n] as const;' }] },
  { id: 'R10', pr: '#3358', bug: 'GitHub-hosted fallback while prepaid self-hosted capacity sat idle', edits: [{ file: 'route-runner.mts', find: '\tfor (const candidate of input.candidates) {\n\t\tconst load = labelLoad(', replace: '\tfor (const candidate of [] as ExternalCandidate[]) {\n\t\tconst load = labelLoad(' }] },
  { id: 'R11', pr: '#3358', bug: 'stale prepaid wallet evidence admitted a metered pool', edits: [{ file: 'route-runner.mts', find: '\t\tobservedAtMs > nowMs ||\n\t\tnowMs - observedAtMs > PREPAID_EVIDENCE_MAX_AGE_MS\n', replace: '\t\tobservedAtMs > nowMs\n' }] },
  { id: 'R12', pr: '#1972', bug: 'an expired routing slip still decided the route', edits: [{ file: 'runner-routing.mts', find: 'expiresAtMs <= context.nowMs', replace: 'false' }] },
  { id: 'R13', pr: 'HOB-23', bug: 'a label observed twice doubled its share (found by the PoolRouting model)', edits: byId },
  { id: 'R14', pr: 'HOB-23', bug: 'a pool listed as both peer and external candidate doubled its share in the ladder', edits: byId },
  { id: 'R15', pr: '#3466', bug: 'every merge group went to ubuntu-24.04 while a quiet fleet sat idle', edits: unprovenZero },
  { id: 'R16', pr: '#3466', bug: 'hobo-trunk, hobo, the box and Agent37 got zero share of a quiet fleet', edits: unprovenZero },
  { id: 'R17', pr: 'HOB-23', bug: 'a saturated PR batch walked a priority ladder (trunk, hobo, Agent37 overflow, external) instead of sharing by capacity', edits: [{ file: 'route-runner.mts', find: 'useUnclaimed ? unclaimed : pools,', replace: '(useUnclaimed ? unclaimed : pools).filter((pool, index, all) => index === all.findIndex((first) => first.freeSlots > 0)),' }] },
  { id: 'R18', pr: '#3466', bug: 'an unreadable runner page (route token lacks permission) scored hobo and hobo-trunk at zero slots', edits: [{ file: 'route-runner.mts', find: 'return queueReadable ? UNREADABLE_RUNNER_PAGE_SLOTS : 0;', replace: 'return 0;' }] },
  { id: 'R19', pr: 'HOB-23', bug: 'the box local-runner jq filter had unescaped quotes in test(), bash split the command and every scan matched nothing for 9 hours while 148 jobs waited', edits: [{ file: 'pool-routing.mts', find: '\treturn nowMs - job.createdAtMs >= matcher.minAgeSeconds * 1000;', replace: '\treturn false;' }] },
  { id: 'R20', pr: 'HOB-23', bug: 'a pool idle with capacity beside eligible queued work raised no alert', edits: [{ file: 'pool-routing.mts', find: 'input.ticksWithoutLaunch >= STARVE_TICKS', replace: 'input.ticksWithoutLaunch >= 1e9' }] },
  { id: 'R21', pr: 'HOB-23', bug: 'a metered pool could take jobs past its included minutes (Blacksmith, Depot)', edits: [{ file: 'route-runner.mts', find: '\tif (minutesRemaining < 1) return { eligible: false, why: "exhausted" };\n', replace: '' }] },
  { id: 'R22', pr: 'HOB-23', bug: 'Boat start-cap exhaustion: a down pool still counted its listed idle runners', edits: [{ file: 'pool-routing.mts', find: '(pool) => pool.standing !== "excluded" && pool.slots > 0,', replace: '(pool) => pool.slots > 0,' }] },
  { id: 'R23', pr: 'HOB-23', bug: 'Boat ref-* runner-setup failures counted as timely pickups, so one failure made a pool healthy (found by the PoolHealth model)', edits: [{ file: 'route-runner.mts', find: '\t\tjob.failedAtStartMs === undefined &&\n\t\tseconds(job.startedAtMs, nowMs) <= windowSeconds', replace: '\t\tseconds(job.startedAtMs, nowMs) <= windowSeconds' }] },
  { id: 'R24', pr: 'HOB-23', bug: 'an unreadable jobs page left a pool assignable on no evidence', edits: [{ file: 'pool-routing.mts', find: '\tif (!evidence.queueReadable) return down;\n', replace: '' }] },
  { id: 'R25', pr: 'HOB-23', bug: 'selection by start wait alone sent a 60-minute job to the pool that starts it first', edits: [{ file: 'pool-routing.mts', find: '\t\tseconds: start + run,', replace: '\t\tseconds: start,' }] },
  { id: 'R26', pr: 'HOB-23', bug: 'a faster dearer pool (metered minutes) won over free capacity', edits: [{ file: 'pool-routing.mts', find: '\tconst inClass = usable.filter(\n\t\t(pool) => PRICE_RANK[pool.priceClass] === cheapest,\n\t);', replace: '\tconst inClass = usable;' }] },
  { id: 'R27', pr: '#3487', bug: 'a batch was sent to a pool too small to absorb it while GitHub-hosted was idle', edits: [{ file: 'route-runner.mts', find: 'if (available * BATCH_WAVE_LIMIT < batchJobs)', replace: 'if (false)' }] },
  { id: 'R28', pr: '#3501', bug: 'a rate-limited repository read (403) left PR-batch and merge-group routes without public compute evidence, so the required route job failed instead of using ubuntu-24.04', edits: [{ file: 'route-runner.mts', find: '\t\tif (THROTTLED_STATUSES.has(response.status)) {', replace: '\t\tif (false) {' }] },
  { id: 'R29', pr: '#3488', bug: 'a saturated PR batch chose a pool whose idle slot was already claimed', edits: [{ file: 'route-runner.mts', find: 'freeSlots: Math.max(0, pool.freeSlots - claimed),', replace: 'freeSlots: pool.freeSlots,' }] },
  { id: 'R30', pr: '#3488', bug: 'an unreadable runner page and no pickup were treated as proven fleet capacity', edits: [{ file: 'route-runner.mts', find: 'evidence === undefined', replace: 'false' }] },
  { id: 'R31', pr: '#3500', bug: 'a batch was sent to a pool too small to absorb it while GitHub-hosted was busy', edits: [{ file: 'route-runner.mts', find: '\t\tinput.batch === undefined ? undefined : input.batch.jobs * batchesDeciding;', replace: '\t\tinput.batch?.idleAlternative === true\n\t\t\t? input.batch.jobs * batchesDeciding\n\t\t\t: undefined;' }] },
  { id: 'R32', pr: '#3492', bug: 'paid pool capacity admitted without a scoped claim', edits: [{ file: 'pool-authorization.ts', find: 'if (!paid) return pool;', replace: 'if (true) return pool;' }] },
  { id: 'R33', pr: '#3492', bug: 'an undeclared Agent37 pool entered the batch decision', edits: [{ file: 'route-runner.mts', find: '\t\t\treturn [fleetPool];', replace: '\t\t\treturn [fleetPool, { id: "implicit", label: "hobo-agent37", tier: "agent37", priceClass: "prepaid", health: "healthy", freeSlots: 1, reason: "implicit" }];' }] },
];

const repo = path.resolve('.');
const scratch = path.join(repo, '.cache', 'hobo-pool-routing-regressions');
const testName = 'routing-regressions.property.test.ts';

function copyTree(dir: string, edits: readonly Edit[]) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.join(dir, 'scripts', 'ci'), { recursive: true });
  mkdirSync(path.join(dir, 'scripts', 'test'), { recursive: true });
  for (const file of ['route-runner.mts', 'runner-routing.mts', 'pool-routing.mts', 'pick-job.mts'])
    cpSync(path.join(repo, 'scripts', 'ci', file), path.join(dir, 'scripts', 'ci', file));
  cpSync(path.join(repo, 'scripts', 'test', testName), path.join(dir, 'scripts', 'test', testName));
  mkdirSync(path.join(dir, 'packages', 'ci', 'core', 'src'), { recursive: true });
  cpSync(path.join(repo, 'packages', 'ci', 'core', 'src', 'pool-authorization.ts'), path.join(dir, 'packages', 'ci', 'core', 'src', 'pool-authorization.ts'));
  for (const edit of edits) {
    const target = edit.file === 'pool-authorization.ts' ? path.join(dir, 'packages', 'ci', 'core', 'src', edit.file) : path.join(dir, 'scripts', 'ci', edit.file);
    const text = readFileSync(target, 'utf8');
    const at = text.indexOf(edit.find);
    if (at === -1 || text.indexOf(edit.find, at + 1) !== -1)
      throw new Error(`mutation anchor must occur exactly once in ${edit.file}: ${JSON.stringify(edit.find)}`);
    writeFileSync(target, text.replace(edit.find, edit.replace));
  }
}

function run(dir: string, pattern?: string) {
  const args = ['--disable-warning=ExperimentalWarning', '--import', 'tsx', '--test-reporter=spec'];
  if (pattern) args.push(`--test-name-pattern=^${pattern} `);
  args.push(path.join(dir, 'scripts', 'test', testName));
  return spawnSync(process.execPath, args, { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

let failed = false;
try {
  const baseline = path.join(scratch, 'baseline');
  copyTree(baseline, []);
  const clean = run(baseline);
  if (clean.status !== 0 || !/ℹ fail 0/u.test(clean.stdout) || !/ℹ pass [1-9]/u.test(clean.stdout)) {
    failed = true;
    console.log(`FAIL the regression properties do not all pass on the current code\n${clean.stdout.slice(-4000)}`);
  }
  const names = new Set([...readFileSync(path.join(repo, 'scripts', 'test', testName), 'utf8').matchAll(/it\("(R\d\d) /gu)].map((m) => m[1]));
  for (const row of REGRESSIONS) {
    if (!names.has(row.id)) {
      failed = true;
      console.log(`FAIL ${row.id}: no property with that id`);
      continue;
    }
    const dir = path.join(scratch, row.id);
    copyTree(dir, row.edits);
    const mutant = run(dir, row.id);
    const ran = new RegExp(`✖ ${row.id} `, 'u').test(mutant.stdout) && /ℹ pass 0/u.test(mutant.stdout) && /ℹ fail 1\b/u.test(mutant.stdout);
    if (mutant.status === 0 || !ran) {
      failed = true;
      console.log(`FAIL ${row.id} (${row.pr}): the property ${ran ? 'still passes' : 'did not run'} with the fix reverted`);
    } else console.log(`PASS ${row.id} (${row.pr}): fails with the fix reverted — ${row.bug}`);
  }
  for (const id of names) if (!REGRESSIONS.some((row) => row.id === id)) {
    failed = true;
    console.log(`FAIL ${id}: a property without a pre-fix mutation`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
if (failed) process.exit(1);
