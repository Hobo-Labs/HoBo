import assert from "node:assert/strict";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { repoPath } from "@hobo/repo-root";
import {
	assertModelCheckExited,
	checkerArgs,
	DECLINED,
	defaultCheckers,
	type ModelChecker,
	runBoundedModelCheck,
	runModelCheck,
	runModelCheckAsync,
	sameVerdict,
	verdict,
} from "../src/model-check.mts";
import { measuredModel, verifiedResult } from "../src/native.mts";
import { checkedSmtOutput, solveSmt } from "../src/smt.mts";

const cwd = mkdtempSync(join(tmpdir(), "hobo-model-check-test-"));
after(() => rmSync(cwd, { recursive: true, force: true }));

function fake(script: string): ModelChecker {
	return {
		command: process.execPath,
		prefix: ["-e", script, "--"],
		dropped: new Set(["-cleanup"]),
		droppedWithValue: new Set(["-metadir"]),
	};
}

const echo = fake(
	"process.stdout.write(JSON.stringify({ args: process.argv.slice(1), tmp: process.env.TMPDIR }))",
);
const decline = fake(
	`process.stderr.write(${JSON.stringify(`${DECLINED}: liveness\n`)}); process.exit(1)`,
);
const violate = fake(
	'process.stdout.write("Error: Invariant Safe is violated.\\n"); process.exit(12)',
);

describe("model checker helper", () => {
	it("drops the flags a checker does not take and keeps the rest", () => {
		assert.deepEqual(
			checkerArgs(echo, [
				"-workers",
				"1",
				"-metadir",
				"states",
				"-cleanup",
				"-deadlock",
				"-config",
				"M.cfg",
				"M.tla",
			]),
			[
				"-e",
				echo.prefix[1],
				"--",
				"-workers",
				"1",
				"-deadlock",
				"-config",
				"M.cfg",
				"M.tla",
			],
		);
	});

	it("resolves the pinned primary and fallback checkers", () => {
		const [primary, fallback] = defaultCheckers();
		assert.match(primary?.prefix[0] ?? "", /tla-next\/dist\/cli\.js$/u);
		assert.match(fallback?.prefix[0] ?? "", /tla\/dist\/cli\.js$/u);
	});

	it("reruns a model the primary declines on the fallback", () => {
		const result = runModelCheck(["-workers", "1", "M.tla"], {
			cwd,
			mode: "default",
			checkers: [decline, echo],
		});
		assert.equal(result.status, 0);
		assert.deepEqual(JSON.parse(result.stdout).args, [
			"-workers",
			"1",
			"M.tla",
		]);
	});

	it("keeps a counterexample from the primary", () => {
		const result = runModelCheck(["M.tla"], {
			cwd,
			mode: "default",
			checkers: [violate, echo],
		});
		assert.equal(result.status, 12);
		assert.match(result.stdout, /Invariant Safe is violated/u);
	});

	it("gives each run a private temporary directory and removes it", async () => {
		const sync = JSON.parse(
			runModelCheck([], { cwd, mode: "default", checkers: [echo] }).stdout,
		).tmp as string;
		const later = JSON.parse(
			(await runModelCheckAsync([], { cwd, mode: "default", checkers: [echo] }))
				.stdout,
		).tmp as string;
		assert.notEqual(sync, later);
		assert.notEqual(sync, tmpdir());
		assert.equal(existsSync(sync), false);
		assert.equal(existsSync(later), false);
	});

	it("falls back asynchronously too", async () => {
		const result = await runModelCheckAsync(["M.tla"], {
			cwd,
			mode: "default",
			checkers: [decline, echo],
		});
		assert.deepEqual(JSON.parse(result.stdout).args, ["M.tla"]);
	});

	it("kills a checker that outlives its deadline", () => {
		const result = runModelCheck([], {
			cwd,
			mode: "default",
			timeoutMs: 100,
			checkers: [fake("setInterval(() => {}, 1000)")],
		});
		assert.equal(result.signal, "SIGKILL");
		assert.throws(
			() => runModelCheck([], { cwd, timeoutMs: 0, checkers: [echo] }),
			RangeError,
		);
	});

	it("reads TLC, tla-next and tla-ts verdicts alike", () => {
		const of = (stdout: string, status = 12) =>
			verdict({ status, signal: null, stdout, stderr: "", checker: "x" });
		assert.ok(
			sameVerdict(
				of("Error: Temporal properties were violated."),
				of("Error: Temporal property Placed was violated."),
			),
		);
		assert.ok(
			sameVerdict(
				of("Error: Invariant A is violated."),
				of("Error: Invariant A is violated.\n9 distinct states found"),
			),
		);
		assert.ok(
			!sameVerdict(
				of("Error: Invariant A is violated."),
				of("Error: Invariant B is violated."),
			),
		);
		const pass = (count: string) =>
			of(
				`Model checking completed. No error has been found.\n${count} distinct states found`,
				0,
			);
		assert.ok(sameVerdict(pass("1,024"), pass("1024")));
		assert.ok(!sameVerdict(pass("1024"), pass("1023")));
	});

	it("fails a differential run when the checkers disagree", () => {
		const pass = fake(
			'process.stdout.write("No error has been found.\\n4 distinct states found\\n")',
		);
		assert.throws(
			() =>
				runModelCheck(["M.tla"], {
					cwd,
					mode: "differential",
					reference: pass,
					checkers: [violate],
				}),
			/model checkers disagree/u,
		);
		const agreed = runModelCheck(["M.tla"], {
			cwd,
			mode: "differential",
			reference: violate,
			checkers: [decline, violate],
		});
		assert.equal(agreed.status, 12);
	});
});

describe("bounded model checks", () => {
	function bounded(script: string, timeoutMs: number) {
		return runBoundedModelCheck(["-workers", "1"], cwd, {
			timeoutMs,
			checkers: [fake(script)],
		});
	}

	it("passes the model arguments to each checker", () => {
		const result = bounded(
			"process.stdout.write(JSON.stringify(process.argv.slice(1)))",
			5_000,
		);
		assert.equal(result.status, 0);
		assert.deepEqual(JSON.parse(result.stdout), ["-workers", "1"]);
	});

	it("kills a checker that never finishes and reports a timeout", () => {
		const result = bounded("setInterval(() => {}, 1000)", 100);
		const error: NodeJS.ErrnoException | undefined = result.error;
		assert.equal(error?.code, "ETIMEDOUT");
		assert.equal(result.signal, "SIGKILL");
	});

	it("fails instead of accepting output beyond its capture bound", () => {
		const result = bounded(
			"process.stdout.write(Buffer.alloc(17 * 1024 * 1024))",
			5_000,
		);
		const error: NodeJS.ErrnoException | undefined = result.error;
		assert.equal(error?.code, "ENOBUFS");
	});

	it("rejects a signaled checker even if it printed a counterexample", () => {
		const result = bounded(
			'require("node:fs").writeSync(1, "Invariant Guard is violated"); process.kill(process.pid, "SIGKILL")',
			5_000,
		);
		assert.match(result.stdout, /Invariant Guard is violated/u);
		assert.equal(result.signal, "SIGKILL");
		assert.throws(
			() => assertModelCheckExited(result),
			/without a normal exit/u,
		);
	});

	it("does not allow callers to extend or remove the deadline", () => {
		assert.throws(() => bounded("", 60_001), RangeError);
		assert.throws(() => bounded("", 0), RangeError);
		assert.throws(() => bounded("", 1.5), RangeError);
	});
});

describe("native model selection", () => {
	it("leaves new specifications, missing configs and custom flags on the ordinary path", () => {
		const args = [
			"-workers",
			"1",
			"-metadir",
			"states",
			"-config",
			"Example.cfg",
			"Example.tla",
		];
		writeFileSync(join(cwd, "Example.tla"), "---- MODULE Example ----\n====\n");
		assert.equal(measuredModel(args, cwd), undefined);
		writeFileSync(join(cwd, "Example.cfg"), "SPECIFICATION Spec\n");
		assert.equal(measuredModel(args, cwd), undefined);
		assert.equal(measuredModel(["-simulate", ...args], cwd), undefined);
	});
	it("selects only the measured counterexample input and flag combination", () => {
		const models = repoPath(
			import.meta.url,
			".agents/skills/verify-broker-catalog-ordering/models",
		);
		const name = "CatalogOrdering.tla";
		const cfg = readFileSync(join(models, "CatalogOrdering.cfg"), "utf8")
			.replace("CheckPrice = TRUE", "CheckPrice = FALSE")
			.replace(/INVARIANTS .+/u, "INVARIANT OnlyValidPrices");
		writeFileSync(join(cwd, name), readFileSync(join(models, name)));
		writeFileSync(join(cwd, "Mutant.cfg"), cfg);
		const args = ["-workers", "1", "-config", "Mutant.cfg", name];
		assert.equal(measuredModel(args, cwd)?.split("\t")[3], "OnlyValidPrices");
		for (const extra of [
			["-metadir", "states"],
			["-simulate", "1"],
			["-fp", "0", "-metadir", "states"],
		])
			assert.equal(
				measuredModel([...args.slice(0, 2), ...extra, ...args.slice(2)], cwd),
				undefined,
			);
		writeFileSync(join(cwd, "Mutant.cfg"), cfg + "\n");
		assert.equal(measuredModel(args, cwd), undefined);
	});
	it("requires a normal violation exit and exactly the recorded invariant", async () => {
		const measured = "digest\tExample\tinvariant\tSafe\t7";
		const checker = { ...violate, measured };
		const result = runModelCheck([], { cwd, checkers: [checker] });
		assert.equal(result.status, 12);
		const initial = {
			...result,
			stdout: "Error: Invariant Safe is violated by the initial state:\n",
		};
		assert.equal(verifiedResult(initial, measured), initial);
		assert.equal(
			(await runModelCheckAsync([], { cwd, checkers: [checker] })).status,
			12,
		);
		for (const patch of [
			{ status: 0 },
			{ status: 1 },
			{ status: null, signal: "SIGKILL" as const },
			{ error: new Error("timeout") },
			{ stdout: "" },
			{ stdout: result.stdout.repeat(2) },
			{ stdout: result.stdout.replace("Safe", "Unsafe") },
			{ stdout: result.stdout + "Error: Invariant Other is violated.\n" },
		])
			assert.throws(
				() => verifiedResult({ ...result, ...patch }, measured),
				/unexpected tlc-rs counterexample/u,
			);
		await assert.rejects(
			runModelCheckAsync([], {
				cwd,
				checkers: [{ ...checker, measured: measured.replace("Safe", "Other") }],
			}),
			/expected Other/u,
		);
	});
	it("requires both counts, completion and an empty queue for a native pass", () => {
		const result = {
			checker: "native",
			signal: null,
			status: 0,
			stderr: "",
			stdout:
				"Model checking completed. No error has been found.\n4 states generated, 3 distinct states found, 0 states left on queue.\n",
		};
		const row = "digest\tExample\t4\t3";
		assert.equal(verifiedResult(result, row), result);
		for (const stdout of [
			"",
			result.stdout.replace("4 states", "3 states"),
			result.stdout.replace("3 distinct", "2 distinct"),
			result.stdout.replace("0 states", "1 states"),
		]) {
			assert.throws(
				() => verifiedResult({ ...result, stdout }, row),
				/unexpected tlc-rs/u,
			);
		}
		assert.throws(
			() => verifiedResult(result, "digest\tmutant"),
			/unexpected tlc-rs/u,
		);
		assert.equal(
			verifiedResult({ ...result, status: 12 }, "digest\tmutant").status,
			12,
		);
	});
});

it("requires the full ordered SMT verdicts including every negative control", () => {
	for (const engine of ["yices", "cvc5", "z3"] as const) {
		const output = "unsat\nsat\n";
		assert.equal(checkedSmtOutput(output, engine, "us"), output);
		for (const actual of [
			"",
			"sat",
			"unsat",
			"sat\nunsat",
			"unsat\nunknown",
			"unsat\nsat\nsat",
			"unsat\nsat\n(error)",
		])
			assert.throws(
				() => checkedSmtOutput(actual, engine, "us"),
				/SMT verdicts/u,
			);
	}
});

it("checks measured SMT verdicts when Z3 replaces a missing native solver", () => {
	if (process.platform !== "linux" || process.arch !== "x64") return;
	const input = readFileSync(
		repoPath(
			import.meta.url,
			"packages/internal/core/management/model/host-lease.smt2",
		),
		"utf8",
	);
	const solver = join(cwd, "invalid-z3");
	writeFileSync(solver, '#!/bin/sh\ncat >/dev/null\necho "$@"\n', {
		mode: 0o700,
	});
	const env = process.env;
	try {
		process.env = { ...env, XDG_CACHE_HOME: cwd, HOBO_Z3: solver };
		assert.equal(
			solveSmt(2, { input: `${input} `, encoding: "utf8" }),
			"-in -T:2\n",
		);
		assert.throws(
			() => solveSmt(2, { input, encoding: "utf8" }),
			/Unexpected z3 SMT verdicts/u,
		);
	} finally {
		process.env = env;
	}
});
