import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const scratch=mkdtempSync(path.join(os.tmpdir(),'hobo-pool-routing-z3-'));
const env={...process.env};
const MUTATIONS=['admit-down','unproven-zero','probational-equal','off-by-one','no-decrement','merge-best','no-evidence-admitted','cross-class','stale-as-fresh','timeout-ignored','ignore-ledger','ignore-run'];
try {
  if (env.BUDGET_Z3_PYTHONPATH) env.PYTHONPATH=env.BUDGET_Z3_PYTHONPATH;
  const probe=spawnSync('python3',['-c','import z3; assert z3.get_version_string() == "4.15.4"'],{env,stdio:'ignore'});
  if (probe.status !== 0) {
    const target=path.join(scratch,'python');
    const install=spawnSync('python3',['-m','pip','install','--disable-pip-version-check','--no-cache-dir','--no-deps','--require-hashes','--only-binary=:all:','--target',target,'-r',path.resolve('.agents/skills/verify-broker-budget-authority/proof/requirements-z3.txt')],{env,stdio:'inherit'});
    if (install.error) throw install.error;
    if (install.status !== 0) throw new Error(`Z3 installation failed (${install.status ?? 'no exit status'})`);
    env.PYTHONPATH=target;
  }
  const proof=fileURLToPath(new URL('../proof/pool_routing_induction.py',import.meta.url));
  const result=spawnSync('python3',[proof],{env:{...env,POOL_PROOF_MUTATION:'none'},stdio:'inherit'});
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode=result.status ?? 1;
  for (const mutation of MUTATIONS) {
    const mutant=spawnSync('python3',[proof],{env:{...env,POOL_PROOF_MUTATION:mutation},encoding:'utf8'});
    if (mutant.status === 0 || !/^FAIL /mu.test(mutant.stdout)) {
      console.log(`FAIL mutation ${mutation}: Z3 found no counterexample`);
      process.exitCode=1;
    } else console.log(`PASS mutation ${mutation}: Z3 counterexample (${mutant.stdout.split('\n').find((line)=>line.startsWith('FAIL '))})`);
  }
} finally {
  rmSync(scratch,{recursive:true,force:true});
}
