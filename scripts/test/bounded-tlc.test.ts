import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, it } from "node:test";
import { assertTlcExited, runBoundedTlc } from "../lib/bounded-tlc.ts";

const cwd = process.cwd();

function child(script: string, timeoutMs: number) {
	return runBoundedTlc("fixture.jar", ["-workers", "1"], cwd, {
		executable: process.execPath,
		prefixArgs: ["-e", script, "--"],
		timeoutMs,
	});
}

describe("TLC process bounds", () => {
	it("passes the fixed heap and model arguments to each checker", () => {
		const result = child(
			"process.stdout.write(JSON.stringify(process.argv.slice(1)))",
			5_000,
		);
		assert.equal(result.status, 0);
		const argv: string[] = JSON.parse(result.stdout);
		const modules = argv[2]?.replace("-Djava.io.tmpdir=", "") ?? "";
		assert.match(modules, /hobo-tlc-/u);
		assert.deepEqual(argv, [
			"-XX:+UseParallelGC",
			"-Xmx512m",
			`-Djava.io.tmpdir=${modules}`,
			"-cp",
			"fixture.jar",
			"tlc2.TLC",
			"-workers",
			"1",
		]);
	});

	it("gives each checker its own module directory and removes it afterwards", () => {
		const script =
			"process.stdout.write(process.argv.find((arg) => arg.startsWith('-Djava.io.tmpdir=')) ?? '')";
		const first = child(script, 5_000).stdout;
		const second = child(script, 5_000).stdout;
		assert.notEqual(first, second);
		assert.equal(existsSync(first.replace("-Djava.io.tmpdir=", "")), false);
	});

	it("kills a checker that never finishes and reports a timeout", () => {
		const result = child("setInterval(() => {}, 1000)", 100);
		const error: NodeJS.ErrnoException | undefined = result.error;
		assert.equal(error?.code, "ETIMEDOUT");
		assert.equal(result.signal, "SIGKILL");
	});

	it("fails instead of accepting output beyond its capture bound", () => {
		const result = child(
			"process.stdout.write(Buffer.alloc(17 * 1024 * 1024))",
			5_000,
		);
		const error: NodeJS.ErrnoException | undefined = result.error;
		assert.equal(error?.code, "ENOBUFS");
	});

	it("rejects a signaled checker even if it printed a counterexample", () => {
		const result = child(
			'require("node:fs").writeSync(1, "Invariant Guard is violated"); process.kill(process.pid, "SIGKILL")',
			5_000,
		);
		assert.match(result.stdout, /Invariant Guard is violated/);
		assert.equal(result.signal, "SIGKILL");
		assert.throws(() => assertTlcExited(result), /without a normal exit/);
	});

	it("does not allow callers to extend or remove the deadline", () => {
		assert.throws(() => child("", 60_001), RangeError);
		assert.throws(() => child("", 0), RangeError);
		assert.throws(() => child("", 1.5), RangeError);
	});
});
