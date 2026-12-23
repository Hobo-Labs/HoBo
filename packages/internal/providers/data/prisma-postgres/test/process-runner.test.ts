import { describe, expect, it } from "vitest";
import { createNodeProcessRunner } from "../src/process-runner.js";

describe("real process runner", () => {
	it("passes argv literally, supplies only the requested environment, and supports stdin", async () => {
		const marker = "literal; $(echo injected)";
		const result = await createNodeProcessRunner().run(
			[
				process.execPath,
				"-e",
				"delete process.env.LD_LIBRARY_PATH; process.stdin.on('data', d => process.stdout.write(JSON.stringify({argument:process.argv[1],environment:process.env,stdin:String(d)})))",
				marker,
			],
			{ env: { HOBO_FIXTURE_VALUE: "bound" }, stdin: "input", timeoutMs: 5000 },
		);
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({
			argument: marker,
			environment: { HOBO_FIXTURE_VALUE: "bound" },
			stdin: "input",
		});
	});
	it("bounds output while the child is producing it", async () => {
		await expect(
			createNodeProcessRunner({ maxOutputBytes: 128 }).run(
				[process.execPath, "-e", "process.stdout.write('x'.repeat(2048))"],
				{ env: {}, timeoutMs: 5000 },
			),
		).rejects.toThrow(/byte limit/u);
	});
	it("kills a hung process at its deadline and reports an uncertain outcome", async () => {
		await expect(
			createNodeProcessRunner().run(
				[process.execPath, "-e", "setInterval(() => {}, 1000)"],
				{ env: {}, timeoutMs: 100 },
			),
		).rejects.toMatchObject({ code: "PROVIDER_OPERATION_AMBIGUOUS" });
	});
	it("bounds diagnostics as it bounds output", async () => {
		await expect(
			createNodeProcessRunner({ maxOutputBytes: 128 }).run(
				[process.execPath, "-e", "process.stderr.write('x'.repeat(2048))"],
				{ env: {}, timeoutMs: 5000 },
			),
		).rejects.toThrow(/stderr exceeded its byte limit/u);
	});
	it("confirms no outcome when the program cannot start or stops reading its input", async () => {
		const runner = createNodeProcessRunner();
		await expect(
			runner.run([`${process.execPath}-that-does-not-exist`], {
				env: {},
				timeoutMs: 5000,
			}),
		).rejects.toThrow(/failed to start/u);
		await expect(
			runner.run(
				[
					process.execPath,
					"-e",
					"require('node:fs').closeSync(0); setInterval(() => {}, 1000)",
				],
				{ env: {}, stdin: "x".repeat(4 * 1024 * 1024), timeoutMs: 5000 },
			),
		).rejects.toThrow(/stdin closed before/u);
	});
	it("starts nothing without a program, a finite deadline or a positive output limit", async () => {
		const runner = createNodeProcessRunner();
		for (const [argv, timeoutMs] of [
			[[], 1000],
			[[process.execPath, "a\0b"], 1000],
			[[process.execPath], 0],
		] as const)
			await expect(runner.run(argv, { env: {}, timeoutMs })).rejects.toThrow(
				/requires argv and a finite positive timeout/u,
			);
		expect(() => createNodeProcessRunner({ maxOutputBytes: 0 })).toThrow(
			/positive safe integer/u,
		);
	});
});
