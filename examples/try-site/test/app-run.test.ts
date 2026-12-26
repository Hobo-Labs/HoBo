import { parseTestRun } from "@hobo/core/execution-evidence-schemas";
import { describe, expect, it } from "vitest";

import {
	type AppUnderTest,
	formatAppRun,
	type RunIdentity,
	type RunTools,
	recordAppRun,
} from "../app-run.js";

const identity: RunIdentity = {
	mode: "browser",
	revision: "a".repeat(40),
	version: `sha256:${"b".repeat(64)}`,
	target: "browser",
};
const secret = "https://user:hunter2@example.com";

function setup(changes: Partial<AppUnderTest> = {}) {
	const calls: string[] = [];
	const failures: string[] = [];
	let clock = Date.parse("2026-12-26T10:00:00Z");
	const step = (name: string, result: string) => async () => {
		calls.push(name);
		clock += 100;
		return result;
	};
	const app: AppUnderTest = {
		artifacts: async () => [
			`b@sha256:${"2".repeat(64)}`,
			`a@sha256:${"1".repeat(64)}`,
		],
		start: async () => {
			calls.push("start");
		},
		probe: step("probe", "The page answered."),
		firstUse: step("firstUse", "The greeting appeared."),
		backup: { notApplicable: "The app stores nothing." },
		restore: { neverRun: "Nobody tried it." },
		teardown: step("teardown", "The browser closed."),
		...changes,
	};
	const record = (tools: Partial<RunTools> = {}) =>
		recordAppRun(identity, app, {
			now: () => clock,
			pause: () => new Promise((resolve) => setImmediate(resolve)),
			reportFailure: (name, { message }) =>
				failures.push(`${name}: ${message}`),
			...tools,
		});
	return { calls, failures, record };
}

const fail = async () => {
	throw new Error(secret);
};

describe("recordAppRun", () => {
	it("records each step and keeps the skipped ones apart", async () => {
		const { calls, record } = setup();
		const run = await record();
		expect(calls).toEqual(["start", "probe", "firstUse", "teardown"]);
		expect(run).toMatchObject({
			...identity,
			date: "2026-12-26",
			durationMs: 300,
			artifacts: [`a@sha256:${"1".repeat(64)}`, `b@sha256:${"2".repeat(64)}`],
			steps: {
				firstUse: { verdict: "passed", durationMs: 100 },
				backup: { verdict: "not-applicable" },
				restore: { verdict: "never-run" },
				teardown: { verdict: "passed" },
			},
		});
		expect(run).not.toHaveProperty("resources");
	});

	it.each<[string, Partial<AppUnderTest>, readonly string[], object]>([
		[
			"start",
			{ start: fail },
			["teardown"],
			{ probe: "failed", firstUse: "never-run", teardown: "passed" },
		],
		[
			"first use",
			{ firstUse: fail },
			["start", "probe", "teardown"],
			{ probe: "passed", firstUse: "failed", teardown: "passed" },
		],
		[
			"cleanup",
			{ teardown: fail },
			["start", "probe", "firstUse"],
			{ probe: "passed", firstUse: "passed", teardown: "failed" },
		],
	])(
		"cleans up after a failed %s and keeps its error private",
		async (name, changes, expectedCalls, verdicts) => {
			const { calls, failures, record } = setup(changes);
			const run = await record();
			expect(calls).toEqual(expectedCalls);
			for (const [step, verdict] of Object.entries(verdicts))
				expect(run.steps).toHaveProperty(`${step}.verdict`, verdict);
			expect(formatAppRun(run)).not.toContain("hunter2");
			expect(failures).toEqual([`${name}: ${secret}`]);
		},
	);

	it("names no artifact when their digests can't be read", async () => {
		const { failures, record } = setup({ artifacts: fail });
		const { artifacts, steps } = await record();
		expect(artifacts).toEqual([]);
		expect(steps.teardown.verdict).toBe("passed");
		expect(failures).toEqual([`artifact digests: ${secret}`]);
	});

	it("cleans up after a synchronous artifact failure", async () => {
		const { calls, failures, record } = setup({
			artifacts: () => {
				throw new Error(secret);
			},
		});
		const run = await record();
		expect(run.artifacts).toEqual([]);
		expect(calls).toEqual(["start", "probe", "firstUse", "teardown"]);
		expect(failures).toEqual([`artifact digests: ${secret}`]);
		expect(formatAppRun(run)).not.toContain("hunter2");
	});

	it("joins the checks after an early sampler rejection", async () => {
		const { calls, record } = setup({
			measured: {
				scope: "The test browser",
				sample: async () => ({ memoryMb: 12, cpuPercent: 2 }),
			},
			firstUse: async () => {
				await new Promise((resolve) => setImmediate(resolve));
				calls.push("firstUse");
				return "The greeting appeared.";
			},
		});
		await expect(record({ pause: fail })).rejects.toThrow(secret);
		expect(calls).toEqual(["start", "probe", "firstUse", "teardown"]);
	});

	it("stops sampling before cleanup if the reporter throws", async () => {
		const { calls, record } = setup({
			probe: fail,
			measured: {
				scope: "The test browser",
				sample: async () => {
					await new Promise((resolve) => setImmediate(resolve));
					calls.push("sample");
					return { memoryMb: 12, cpuPercent: 2 };
				},
			},
		});
		const reportFailure = () => {
			throw new Error("reporting failed");
		};
		const pause = () =>
			new Promise<void>(() => {
				calls.push("pause");
			});
		await expect(record({ reportFailure, pause })).rejects.toThrow(
			"reporting failed",
		);
		expect(calls).toEqual(["start", "sample", "teardown"]);
	});

	it("records the range it measured", async () => {
		const samples = [
			{ memoryMb: 210.4, cpuPercent: 12.5 },
			{ memoryMb: 180.6, cpuPercent: 80.1 },
		];
		let next = 0;
		const { record } = setup({
			measured: {
				scope: "The test browser",
				sample: async () =>
					samples[next++ % 2] ?? { memoryMb: 0, cpuPercent: 0 },
			},
			firstUse: async () => {
				while (next < 4) await new Promise((resolve) => setImmediate(resolve));
				return "The greeting appeared.";
			},
		});
		const { resources } = await record();
		expect(resources).toMatchObject({
			memoryMb: { min: 181, spread: 29 },
			cpuPercent: { min: 13, spread: 67 },
		});
	});

	it("formats a run the same way whatever its key order", async () => {
		const run = await setup().record();
		const reversed = Object.fromEntries(Object.entries(run).reverse());
		expect(formatAppRun(parseTestRun(reversed))).toBe(formatAppRun(run));
	});
});
