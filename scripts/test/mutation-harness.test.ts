import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
	assertionFailure,
	type CommandResult,
	runCommand,
	runVitest,
	vitestFailed,
	vitestPassed,
} from "../checks/mutation-harness.mts";

const COLOURED = {
	...process.env,
	CI: "true",
	FORCE_COLOR: "1",
	GITHUB_ACTIONS: "true",
	GITHUB_STEP_SUMMARY: "",
	NO_COLOR: undefined,
};

it("reports the child timeout once and waits for log cleanup", async () => {
	await assert.rejects(
		runCommand(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
			timeoutMs: 50,
		}),
		/timed out after 50 ms/u,
	);
});

describe("verdicts on a child that prints colour, as CI makes it do", () => {
	let directory: string;
	let passed: CommandResult;
	let failed: CommandResult;
	const vitest = (name: string) =>
		runVitest([name, "--root", directory, "--config", "vitest.config.mts"], {
			env: COLOURED,
			log: join(directory, `${name}.log`),
		});

	before(async () => {
		directory = mkdtempSync(join(tmpdir(), "mutation-harness-"));
		const source = (expected: number) =>
			`import { expect, it } from "vitest";\nit("adds", () => expect(1 + 1).toBe(${expected}));\n`;
		writeFileSync(join(directory, "vitest.config.mts"), "export default {};\n");
		writeFileSync(join(directory, "good.test.ts"), source(2));
		writeFileSync(join(directory, "bad.test.ts"), source(3));
		[passed, failed] = await Promise.all([
			vitest("good.test.ts"),
			vitest("bad.test.ts"),
		]);
	});
	after(() => rmSync(directory, { recursive: true, force: true }));

	it("starts from a child whose raw output splits the text to match", () => {
		for (const [name, text] of [
			["good.test.ts", "Test Files  1 passed"],
			["bad.test.ts", "FAIL  bad.test.ts >"],
		] as const) {
			const raw = readFileSync(join(directory, `${name}.log`), "utf8");
			assert.ok(raw.includes("\u001b["), name);
			assert.ok(!raw.includes(text), name);
		}
	});

	it("tells a pass from a failed assertion", () => {
		assert.equal(vitestPassed(passed), true, passed.output);
		assert.equal(vitestFailed(passed, "good.test.ts"), false);
		assert.equal(vitestPassed(failed), false);
		assert.equal(
			vitestFailed(failed, "bad.test.ts", { assertion: true }),
			true,
			failed.output,
		);
		assert.equal(assertionFailure(failed.output, "FAIL  bad.test.ts >"), true);
	});
});
