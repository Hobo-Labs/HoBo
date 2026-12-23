import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '@hobo/model-check';
const guards = ['RequireClaim', 'RequireFence', 'RequireDoubt'] as const;
const cases = [
  ...guards.map((guard) => ({ name: guard, disabled: guard, invariant: 'EffectAtMostOnce' })),
  { name: 'reaches recovery', disabled: undefined, invariant: 'NoRecovery' },
];
const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-workflow-claim-model-'));
try {
  copyFileSync(fileURLToPath(new URL('../models/WorkflowExecutionClaim.tla', import.meta.url)), path.join(scratch, 'WorkflowExecutionClaim.tla'));
  for (const { name, disabled, invariant } of cases) {
    const settings = guards.map((guard) => `          ${guard} = ${guard === disabled ? 'FALSE' : 'TRUE'}`).join('\n');
    writeFileSync(path.join(scratch, 'Mutant.cfg'), `CONSTANTS Hosts = {"first", "second"}\n${settings}\n          MaxCrashes = 2\nSPECIFICATION Spec\nINVARIANT ${invariant}\n`);
    const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', 'WorkflowExecutionClaim.tla'], { cwd: scratch });
    if (result.error) throw result.error;
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.status === 0 || !output.includes(`Invariant ${invariant} is violated`)) {
      process.stderr.write(output);
      throw new Error(`expected WorkflowExecutionClaim/${name} counterexample`);
    }
    process.stdout.write(`Expected counterexample: WorkflowExecutionClaim/${name}/${invariant}\n`);
  }
} finally { rmSync(scratch, { recursive: true, force: true }); }
