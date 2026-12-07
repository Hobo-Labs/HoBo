import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureZ3, runProofs, Z3_VERSION } from '../../../../scripts/checks/z3-proof.mts';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-z3-guard-'));

function fakeZ3(directory: string, version: string): string {
	mkdirSync(directory, { recursive: true });
	writeFileSync(
		path.join(directory, 'z3.py'),
		`def get_version_string():\n    return "${version}"\n`,
	);
	return directory;
}

function baseEnv(fakePath: string): Record<string, string> {
	const env: Record<string, string> = { ...process.env } as Record<string, string>;
	delete env.BUDGET_Z3_PYTHONPATH;
	env.PYTHONPATH = fakePath;
	return env;
}

try {
	const matching = fakeZ3(path.join(scratch, 'matching'), Z3_VERSION);
	let installs = 0;
	const matchedEnv = ensureZ3(baseEnv(matching), {
		scratchDir: path.join(scratch, 'unused'),
		install() {
			installs += 1;
		},
	});
	assert.equal(installs, 0);
	assert.equal(matchedEnv.PYTHONPATH, matching);

	const wrong = fakeZ3(path.join(scratch, 'wrong'), '0.0.0');
	const replacementScratch = path.join(scratch, 'replacement');
	const replacedEnv = ensureZ3(baseEnv(wrong), {
		scratchDir: replacementScratch,
		install(target) {
			installs += 1;
			fakeZ3(target, Z3_VERSION);
		},
	});
	assert.equal(installs, 1);
	assert.equal(replacedEnv.PYTHONPATH, path.join(replacementScratch, 'python'));
	const afterReplacement = spawnSync(
		'python3',
		['-c', 'import z3; print(z3.get_version_string())'],
		{ env: replacedEnv, encoding: 'utf8' },
	);
	assert.equal(afterReplacement.status, 0);
	assert.equal(afterReplacement.stdout.trim(), Z3_VERSION);

	const failedScratch = path.join(scratch, 'failed');
	assert.throws(
		() =>
			ensureZ3(baseEnv(wrong), {
				scratchDir: failedScratch,
				install(target) {
					fakeZ3(target, '0.0.1');
				},
			}),
		/expected Z3 4\.15\.4/,
	);

	const batchProof = path.join(scratch, 'batch_proof.py');
	writeFileSync(batchProof, 'import sys\nprint("PASS batch")\nsys.exit(0)\n');
	assert.equal(runProofs([{ proof: batchProof }], baseEnv(wrong)), undefined);
	const batched = runProofs([{ proof: batchProof }, { proof: batchProof }], baseEnv(matching));
	assert.deepEqual(batched?.map((result) => [result.status, result.stdout]), [
		[0, 'PASS batch\n'],
		[0, 'PASS batch\n'],
	]);
	console.log('Z3 version guard replaced a wrong import and failed closed after a bad replacement');
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
