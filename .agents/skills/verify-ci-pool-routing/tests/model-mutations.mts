import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const models = fileURLToPath(new URL('../models/', import.meta.url));
const jar = process.env.TLA2TOOLS;
if (!jar) throw new Error('TLA2TOOLS must name the TLC 1.7.4 jar (scripts/checks/state-machine.sh sets it)');

const MUTATIONS: Record<string, Record<string, readonly string[]>> = {
  MeteredPools: {
    'ignore-ledger': ['EmptyLedgerGetsNothing', 'NoSpendPastIncluded', 'ProportionalShare'],
    'stale-fresh': ['StaleIsDown', 'NoSpendPastIncluded', 'ProportionalShare'],
    'metered-first': ['ProportionalShare', 'OrderIndependent'],
    'no-concurrency-cap': ['WithinConcurrency', 'ProportionalShare'],
  },
  PoolHealth: {
    'stale-as-fresh': ['StaleOrUnreadableZero', 'NoAssignmentWithoutEvidence', 'SlotsMatchSpec'],
    'down-with-capacity': ['UnhealthyZeroCapacity', 'NoAssignmentWithoutEvidence', 'SlotsMatchSpec'],
    'timeout-ignored': ['SlotsMatchSpec', 'UnhealthyZeroCapacity'],
    'unreadable-as-healthy': ['StaleOrUnreadableZero', 'NoAssignmentWithoutEvidence', 'SlotsMatchSpec'],
    'refusals-ignored': ['SlotsMatchSpec', 'UnhealthyZeroCapacity'],
    'no-evidence-admitted': ['NoAssignmentWithoutEvidence', 'SlotsMatchSpec'],
  },
  CompletionRouting: {
    'ignore-run': ['ChosenMinimal'],
    'ignore-wait': ['ChosenMinimal'],
    'cross-class': ['PriceClassKept'],
    'stale-as-fresh': ['FreshFirst'],
    priority: ['TieShare', 'OrderIndependent'],
  },
};

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-model-mutants-'));
let failed = false;
try {
  for (const [model, mutations] of Object.entries(MUTATIONS)) {
    copyFileSync(path.join(models, `${model}.tla`), path.join(scratch, `${model}.tla`));
    const base = readFileSync(path.join(models, `${model}.cfg`), 'utf8');
    for (const [mutation, expected] of Object.entries(mutations)) {
      writeFileSync(path.join(scratch, 'Mutant.cfg'), base.replace('Mutation = "none"', `Mutation = "${mutation}"`));
      const uniqueMutationMetadir = path.join(scratch, `${model}-${mutation}-states`);
      const run = spawnSync('java', ['-XX:+UseParallelGC', '-cp', jar, 'tlc2.TLC', '-workers', '1', '-fp', '0', '-metadir', uniqueMutationMetadir, '-config', 'Mutant.cfg', `${model}.tla`], { cwd: scratch, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      const violated = `${run.stdout}\n${run.stderr}`.match(/(?:Invariant|Action property) (\w+) is violated/u)?.[1];
      if (!violated || !expected.includes(violated)) {
        failed = true;
        console.log(`FAIL ${model} ${mutation}: expected a counterexample to ${expected.join(' or ')}, TLC said ${violated ?? 'no violation'}\n${`${run.stdout}\n${run.stderr}`.slice(-800)}`);
      } else console.log(`PASS ${model} ${mutation}: TLC counterexample to ${violated}`);
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
if (failed) process.exit(1);
