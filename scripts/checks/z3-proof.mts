import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const Z3_VERSION = "4.15.4";

export const Z3_REQUIREMENTS = fileURLToPath(
	new URL(
		"../../.agents/skills/verify-broker-budget-authority/proof/requirements-z3.txt",
		import.meta.url,
	),
);

export interface Z3GuardOptions {
	scratchDir: string;
	install?: (target: string, env: Record<string, string>) => void;
}

export interface ProofRun {
	proof: string;
	env?: Record<string, string>;
	expect?: "proof" | "counterexample";
	label?: string;
	fails?: string;
}

export interface ProofResult {
	status: number;
	stdout: string;
	stderr: string;
}

const UNPINNED = 97;

const BATCH = `
import contextlib, io, json, os, runpy, sys, traceback
try:
    import z3
    pinned = z3.get_version_string() == sys.argv[1]
except ImportError:
    pinned = False
if not pinned:
    sys.exit(${UNPINNED})
runs = json.load(sys.stdin)
base = dict(os.environ)
results = []
for run in runs:
    os.environ.clear()
    os.environ.update(base)
    os.environ.update(run["env"])
    out, err = io.StringIO(), io.StringIO()
    status = 0
    sys.argv = [run["proof"]]
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            runpy.run_path(run["proof"], run_name="__main__")
        except SystemExit as exit:
            if exit.code is None:
                status = 0
            elif isinstance(exit.code, int):
                status = exit.code
            else:
                print(exit.code, file=sys.stderr)
                status = 1
        except BaseException:
            traceback.print_exc()
            status = 1
    results.append({"status": status, "stdout": out.getvalue(), "stderr": err.getvalue()})
json.dump(results, sys.__stdout__)
`;

function withPinnedPath(env: Record<string, string>): Record<string, string> {
	return env.BUDGET_Z3_PYTHONPATH
		? {
				...env,
				PYTHONPATH:
					env.BUDGET_Z3_PYTHONPATH +
					(env.PYTHONPATH ? path.delimiter + env.PYTHONPATH : ""),
			}
		: env;
}

interface Z3Probe {
	status: number | null;
	version: string;
}

function probe(env: Record<string, string>): Z3Probe {
	const result = spawnSync(
		"python3",
		["-c", "import z3; print(z3.get_version_string())"],
		{ env, encoding: "utf8" },
	);
	return { status: result.status, version: (result.stdout ?? "").trim() };
}

export function ensureZ3(
	env: Record<string, string>,
	options: Z3GuardOptions,
): Record<string, string> {
	const target = path.join(options.scratchDir, "python");
	if (env.BUDGET_Z3_PYTHONPATH) {
		env.PYTHONPATH =
			env.BUDGET_Z3_PYTHONPATH +
			(env.PYTHONPATH ? path.delimiter + env.PYTHONPATH : "");
	}
	const ambient = probe(env);
	if (ambient.status === 0 && ambient.version === Z3_VERSION) return env;

	if (options.install) {
		options.install(target, env);
	} else {
		const install = spawnSync(
			"python3",
			[
				"-m",
				"pip",
				"install",
				"--disable-pip-version-check",
				"--no-cache-dir",
				"--no-deps",
				"--require-hashes",
				"--only-binary=:all:",
				"--target",
				target,
				"-r",
				Z3_REQUIREMENTS,
			],
			{ env, stdio: "inherit" },
		);
		if (install.error) throw install.error;
		if (install.status !== 0)
			throw new Error(
				`Z3 installation failed (${install.status ?? "no exit status"})`,
			);
	}

	env.PYTHONPATH = target;
	env.BUDGET_Z3_PYTHONPATH = target;
	const installed = probe(env);
	if (installed.status !== 0 || installed.version !== Z3_VERSION) {
		throw new Error(
			`expected Z3 ${Z3_VERSION}, got ${installed.version || "no importable Z3"}`,
		);
	}
	return env;
}

export function runProofs(
	runs: readonly ProofRun[],
	env: Record<string, string>,
	cwd?: string,
): ProofResult[] | undefined {
	const result = spawnSync("python3", ["-c", BATCH, Z3_VERSION], {
		env,
		cwd,
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
		input: JSON.stringify(
			runs.map((run) => ({ proof: run.proof, env: run.env ?? {} })),
		),
	});
	if (result.error) throw result.error;
	if (result.status === UNPINNED) return undefined;
	if (result.status !== 0) {
		process.stderr.write(result.stderr);
		throw new Error(`Z3 proof batch failed (${result.status})`);
	}
	const results = JSON.parse(result.stdout) as ProofResult[];
	if (results.length !== runs.length)
		throw new Error(
			`Z3 proof batch returned ${results.length} of ${runs.length} results`,
		);
	return results;
}

export function verdict(run: ProofRun, result: ProofResult): boolean {
	return run.expect === "counterexample"
		? result.status !== 0 &&
				/^FAIL /mu.test(result.stdout) &&
				result.stdout.includes(run.fails ?? "FAIL ")
		: result.status === 0;
}

export function mutants(
	proof: string,
	variable: string,
	values: readonly string[],
): ProofRun[] {
	return values.map((value) => ({
		proof,
		env: { [variable]: value },
		expect: "counterexample",
		label: value,
	}));
}

export function checkProofs(
	runs: readonly ProofRun[],
	options: { cwd?: string; unset?: readonly string[] } = {},
): boolean {
	const scratch = mkdtempSync(path.join(os.tmpdir(), "hobo-z3-"));
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && !options.unset?.includes(key)) env[key] = value;
	}
	try {
		const results =
			runProofs(runs, withPinnedPath(env), options.cwd) ??
			runProofs(runs, ensureZ3(env, { scratchDir: scratch }), options.cwd);
		if (!results) throw new Error(`expected Z3 ${Z3_VERSION}`);
		let passed = true;
		for (const [index, run] of runs.entries()) {
			const result = results[index];
			if (!result) throw new Error(`missing Z3 proof result ${index}`);
			const name = run.label ?? path.basename(run.proof);
			const ok = verdict(run, result);
			if (run.expect === "counterexample") {
				process.stdout.write(
					ok
						? `Expected proof counterexample: ${name}\n`
						: `${result.stdout}${result.stderr}Missing proof counterexample: ${name}\n`,
				);
			} else {
				process.stdout.write(result.stdout);
				process.stderr.write(result.stderr);
				if (!ok) process.stdout.write(`Proof failed: ${name}\n`);
			}
			if (!ok) passed = false;
		}
		if (!passed) process.exitCode = 1;
		return passed;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
