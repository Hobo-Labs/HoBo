import { describe, expect, it } from "vitest";
import { summarizeFirstUse } from "../src/first-use.js";

const review = { kind: "review-confirmed", elapsedMs: 0 } as const;
const ready = { kind: "server-ready", elapsedMs: 100 } as const;
const complete = [
	review,
	ready,
	ready,
	{ kind: "owner-accessed", elapsedMs: 160 },
	{ kind: "model-connected", elapsedMs: 175 },
	{ kind: "first-reply", elapsedMs: 200 },
] as const;
const actions = { terminalCommands: 0, configurationEdits: 1 };

describe("Nod pilot first use", () => {
	it("counts reviewed attempts and deduplicates success across retries", () => {
		const summary = summarizeFirstUse(
			true,
			[
				[],
				[
					review,
					{ kind: "failed", elapsedMs: 40 },
					{ kind: "failed", elapsedMs: 45 },
				],
				[review, ready],
				[review, { kind: "cancelled", elapsedMs: 30 }],
				[...complete, { kind: "first-reply", elapsedMs: 210 }],
				complete,
			],
			actions,
		);
		expect(summary).toEqual({
			attempts: 4,
			completed: 1,
			abandoned: 2,
			failed: 1,
			modelChecks: [],
			timings: [
				{
					deploymentMs: 100,
					ownerWaitMs: 60,
					modelSetupMs: 15,
					firstReplyWaitMs: 25,
					totalMs: 200,
				},
			],
			zeroTerminalCommands: true,
			zeroConfigurationEdits: false,
		});
	});

	it("reports the last model choice of each attempt apart from the reviewed ones", () => {
		const plan = {
			kind: "model-declared",
			choice: "plan",
			elapsedMs: 900,
		} as const;
		const none = {
			kind: "model-declared",
			choice: "none",
			elapsedMs: 1500,
		} as const;
		expect(
			summarizeFirstUse(
				true,
				[[plan, none], [plan, ...complete], [none]],
				actions,
			),
		).toMatchObject({
			attempts: 1,
			completed: 1,
			modelChecks: [
				{ choice: "none", elapsedMs: 1500 },
				{ choice: "plan", elapsedMs: 900 },
			],
		});
		const account = { ...plan, account: "fixture" };
		for (const attempts of [[[account]], [complete, [account]]])
			expect(() => summarizeFirstUse(true, attempts, actions)).toThrow(
				/^Unknown model choice field: account$/,
			);
		const failed = { kind: "failed", elapsedMs: 40 } as const;
		for (const attempt of [
			[none, plan],
			[review, plan],
			[plan, review, failed, none],
			[plan, ...complete, none],
		])
			expect(() => summarizeFirstUse(true, [attempt], actions)).toThrow();
	});

	it("omits opt-outs and rejects unexpected fields or order", () => {
		const event = { ...review, prompt: "fixture" };
		const failed = { kind: "failed", elapsedMs: 300 } as const;
		expect(summarizeFirstUse(false, [[event]], actions)).toBeUndefined();
		for (const attempts of [
			[[event]],
			[[...complete, { ...complete[5], prompt: "fixture" }]],
			[[review, failed, { ...failed, prompt: "fixture" }]],
			[complete, [event]],
		])
			expect(() => summarizeFirstUse(true, attempts, actions)).toThrow(
				/^Unknown first-use event field: prompt$/,
			);
		const noted = { ...actions, note: "fixture" };
		expect(() => summarizeFirstUse(true, [complete], noted)).toThrow(
			/^Unknown first-use action field: note$/,
		);
		for (const attempts of [
			[[...complete, failed]],
			[[review, failed, { ...ready, elapsedMs: 301 }]],
			[complete, [ready]],
		])
			expect(() => summarizeFirstUse(true, attempts, actions)).toThrow();
		expect(() => summarizeFirstUse(true, [[ready]], actions)).toThrow();
		expect(() =>
			summarizeFirstUse(
				true,
				[[review, ready, { ...ready, elapsedMs: 99 }]],
				actions,
			),
		).toThrow();
	});
});
