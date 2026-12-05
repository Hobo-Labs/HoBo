import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const engine = await import(pathToFileURL(path.resolve(process.env.POOL_ROUTING_ENGINE ?? 'scripts/ci/pool-routing.mts')).href);
const models = fileURLToPath(new URL('../models/', import.meta.url));
const fixturePath = path.resolve('scripts/test/fixtures/pool-routing-counterexamples.json');
const jar = process.env.TLA2TOOLS;
if (!jar) throw new Error('TLA2TOOLS must name the TLC 1.7.4 jar (scripts/checks/state-machine.sh sets it)');

const MUTATIONS: Record<string, readonly string[]> = {
  'admit-down': ['NeverExcluded', 'DownGetsNothing', 'ProvenFirst', 'ProportionalShare', 'SelfHostedWhenCapacity', 'HostedOnlyWhenNoCapacity'],
  'admit-sampled-out': ['NeverExcluded', 'ProportionalShare'],
  'unproven-zero': ['IdleRegisteredEligible', 'HostedOnlyWhenNoCapacity', 'SelfHostedWhenCapacity', 'ProvenFirst', 'ProportionalShare', 'NonzeroChance'],
  'probational-equal': ['ProvenFirst', 'ProportionalShare'],
  'priority': ['ProportionalShare'],
  'boat-pin': ['NeverExcluded', 'PickedFreeSlot', 'ProvenFirst', 'HostedOnlyWhenNoCapacity', 'SelfHostedWhenCapacity', 'BoatIsAuto'],
  'double-count': ['ProportionalShare'],
  'off-by-one': ['NeverExcluded', 'PickedFreeSlot', 'ProvenFirst', 'ProportionalShare'],
  'drop-box': ['HostedOnlyWhenNoCapacity', 'SelfHostedWhenCapacity', 'ProvenFirst', 'ProportionalShare', 'NonzeroChance'],
  'no-decrement': ['WithinCapacity'],
  'batch-ladder': ['BatchIsAuto'],
  'matcher-always-empty': ['WorkConservation'],
  'cross-class': ['PriceClassKept', 'ProvenFirst', 'ProportionalShare', 'NonzeroChance'],
};
const INVARIANTS = ['TypeOK', 'NeverExcluded', 'PickedFreeSlot', 'ProvenFirst', 'WithinCapacity', 'HostedOnlyWhenNoCapacity', 'SelfHostedWhenCapacity', 'BoatIsAuto', 'PriceClassKept', 'BatchIsAuto', 'IdleRegisteredEligible', 'DownGetsNothing', 'ProportionalShare', 'NonzeroChance', 'Placeable', 'WorkConservation'];

type State = { obs: Record<string, string>; free: Record<string, number>; running: Record<string, number>; qd: number; idle: Record<string, number> };

function parseFunction(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [, key = '', value = ''] of text.matchAll(/"([^"]+)"\s*:>\s*("[^"]*"|-?\d+)/gu)) out[key] = value.replace(/^"|"$/gu, '');
  return out;
}

function lastState(log: string): State {
  const states = log.split(/\nState \d+: /u).slice(1);
  assert.ok(states.length > 0, 'TLC printed no trace');
  const last = states.at(-1) ?? '';
  const field = (name: string) => {
    const match = last.match(new RegExp(`/\\\\ ${name} = (\\([^)]*\\))`, 'u'));
    assert.ok(match?.[1], `trace state has no ${name}`);
    return parseFunction(match[1]);
  };
  const num = (record: Record<string, string>) => Object.fromEntries(Object.entries(record).map(([k, v]) => [k, Number(v)]));
  const qd = Number(last.match(/\/\\ qd = (\d+)/u)?.[1] ?? 0);
  return { obs: field('obs'), free: num(field('free')), running: num(field('running')), qd, idle: num(field('idle')) };
}

const specStanding = (obs: string) => obs === 'healthy' || obs === 'unproven-idle' ? 'proven' : obs === 'degraded-in' ? 'probational' : 'excluded';
const priceClass = (label: string) => label === 'agent37' || label === 'boat' ? 'prepaid' : 'free';
function observation(label: string, obs: string, freeSlots: number) {
  const health = obs === 'healthy' ? 'healthy' : obs === 'down' ? 'down' : obs.startsWith('degraded') ? 'degraded' : 'unproven';
  return { id: label, label, tier: 'fleet', health, freeSlots, reason: label, priceClass: priceClass(label),
    idleOnPage: obs === 'unproven-idle' ? Math.max(1, freeSlots) : 0,
    trafficShare: obs.startsWith('degraded') ? 0.5 : obs.startsWith('unproven') ? 0.25 : obs === 'healthy' ? 1 : 0,
    sample: obs.endsWith('-out') ? 0.9 : 0.1 };
}

function engineStates(state: State): State[] {
  const degraded = { ...state, obs: Object.fromEntries(Object.entries(state.obs).map(([p, o]) => [p, o.startsWith('sampled-') ? `degraded-${o.slice('sampled-'.length)}` : o])) };
  const quiet = { ...state, obs: Object.fromEntries(Object.entries(state.obs).map(([p, o]) => [p, o === 'sampled-out' ? 'unproven-out' : o.startsWith('sampled-') ? `degraded-${o.slice('sampled-'.length)}` : o])) };
  return Object.values(state.obs).includes('sampled-out') ? [degraded, quiet] : Object.values(state.obs).some((o) => o.startsWith('sampled-')) ? [degraded] : [state];
}

function engineViolations(state: State): string[] {
  const order = Object.keys(state.obs).sort();
  const observations = order.map((label) => observation(label, state.obs[label], state.free[label]));
  const usableFree = order.some((p) => specStanding(state.obs[p]) !== 'excluded' && state.free[p] > 0 && priceClass(p) === 'free');
  const cheapest = usableFree ? 'free' : 'prepaid';
  const slots = (tier: string) => order.reduce((sum, p) => sum + (specStanding(state.obs[p]) === tier && priceClass(p) === cheapest ? state.free[p] : 0), 0);
  const tier = slots('proven') > 0 ? 'proven' : 'probational';
  const weight = (p: string) => specStanding(state.obs[p]) === tier && priceClass(p) === cheapest && state.free[p] > 0 ? state.free[p] : 0;
  const total = order.reduce((sum, p) => sum + weight(p), 0);
  const capacity = slots('proven') + slots('probational') > 0;
  const bad = new Set<string>();
  const queue = Array.from({ length: state.qd }, (_, id) => ({ id, name: 'unit tests', labels: ['ubuntu-24.04'], createdAtMs: 0 }));
  const healthyWithSlot = order.some((p) => state.obs[p] === 'healthy' && state.free[p] > 0);
  if (healthyWithSlot && queue.length > 0 && engine.pickJob(queue, engine.JOB_MATCHERS.local, 3_600_000) === undefined) bad.add('WorkConservation');
  const counts = new Map<string, number>();
  for (const mode of ['auto', 'boat']) {
    if (engine.normalizeRouteRequest(mode) !== 'auto') bad.add('BoatIsAuto');
    for (let ticket = 0; ticket < Math.max(total, 1); ticket += 1) {
      const choice = engine.choosePool(observations, total === 0 ? 0 : (ticket + 0.5) / total);
      const out = choice.kind === 'pool' ? choice.pool.label : 'hosted';
      if (out === 'hosted' ? capacity : !capacity) bad.add(out === 'hosted' ? 'HostedOnlyWhenNoCapacity' : 'SelfHostedWhenCapacity');
      if (out !== 'hosted') {
        if (specStanding(state.obs[out]) === 'excluded') bad.add('NeverExcluded');
        if (priceClass(out) !== cheapest) bad.add('PriceClassKept');
        if (slots('proven') > 0 && specStanding(state.obs[out]) !== 'proven') bad.add('ProvenFirst');
        if (!(state.free[out] > 0)) bad.add('PickedFreeSlot');
        if (mode === 'auto') counts.set(out, (counts.get(out) ?? 0) + 1);
      }
    }
  }
  if (total > 0) for (const p of order) if ((counts.get(p) ?? 0) !== weight(p)) bad.add('ProportionalShare');
  return [...bad];
}

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-pool-routing-mutants-'));
const recorded: { mutation: string; violated: string; state: State }[] = [];
let failed = false;
try {
  copyFileSync(path.join(models, 'PoolRouting.tla'), path.join(scratch, 'PoolRouting.tla'));
  for (const [mutation, expected] of Object.entries(MUTATIONS)) {
    writeFileSync(path.join(scratch, 'Mutant.cfg'), `CONSTANTS\n    Agent37 = "agent37"\n    Boat = "boat"\n    Box = "box"\n    Trunk = "hobo-trunk"\n    Size = 4\n    Cap = 1\n    Mutation = "${mutation}"\nINIT Init\nNEXT Next\nINVARIANTS\n${INVARIANTS.map((name) => `    ${name}`).join('\n')}\n`);
    const uniqueMutationMetadir = path.join(scratch, `${mutation}-states`);
    const run = spawnSync('java', ['-XX:+UseParallelGC', '-cp', jar, 'tlc2.TLC', '-workers', '1', '-fp', '0', '-metadir', uniqueMutationMetadir, '-config', 'Mutant.cfg', 'PoolRouting.tla'], { cwd: scratch, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const log = `${run.stdout}\n${run.stderr}`;
    const violated = log.match(/Invariant (\w+) is violated/u)?.[1];
    if (!violated || !expected.includes(violated)) {
      failed = true;
      console.log(`FAIL ${mutation}: expected a counterexample to ${expected.join(' or ')}, TLC said ${violated ?? 'no violation'}`);
      continue;
    }
    const states = engineStates(lastState(log));
    const engineBad = states.flatMap((state) => engineViolations(state).filter((name) => name !== 'WithinCapacity').map((name) => `${name} in ${JSON.stringify(state)}`));
    if (engineBad.length > 0) {
      failed = true;
      console.log(`FAIL ${mutation}: the real engine also violates ${engineBad.join('; ')}`);
      continue;
    }
    for (const state of states) recorded.push({ mutation, violated, state });
    console.log(`PASS ${mutation}: TLC counterexample to ${violated}; the engine holds every invariant in that state`);
  }
  if (process.env.POOL_ROUTING_WRITE_COUNTEREXAMPLES === '1') {
    writeFileSync(fixturePath, `${JSON.stringify(recorded, null, '\t')}\n`);
    console.log(`wrote ${recorded.length} counterexamples to ${fixturePath}`);
  } else {
    const kept = JSON.parse(readFileSync(fixturePath, 'utf8')) as { mutation: string }[];
    const missing = Object.keys(MUTATIONS).filter((m) => !kept.some((entry) => entry.mutation === m));
    if (missing.length > 0) {
      failed = true;
      console.log(`FAIL the replay fixture lacks counterexamples for ${missing.join(', ')}`);
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
if (failed) process.exit(1);
