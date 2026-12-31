import fc from "fast-check";
import { expect, it } from "vitest";
import type { JsonBag, JsonValue } from "../../src/json.js";
import { readReplayCommandTree } from "../../src/replay/command-tree.js";
import { validateJournalHistory } from "../../src/replay/journal-history.js";
import { replayRun } from "../../src/replay/replayer.js";
import { createInMemoryEventStore } from "../../src/replay/store.js";
import type { EventEnvelope } from "../../src/replay/types.js";
import { createWorkflowEngine, defineWorkflow } from "../../src/workflow.js";
import { parseRunStartedFact } from "../../src/workflow-value.js";

const streamId = "run/history";
function start(): EventEnvelope {
	const data: JsonBag = { args: null, workflowName: "history", seed: "seed" };
	return {
		id: "start",
		streamId,
		seq: 1,
		type: "run.Started",
		data,
	};
}
function event(seq: number, type: string): EventEnvelope {
	return { id: `${seq}`, streamId, seq, type, data: {} };
}
function terminal(seq: number): EventEnvelope {
	return { ...event(seq, "run.Completed"), data: { result: "recorded" } };
}

it("requires a start at the beginning of the validated prefix", () => {
	expect(() =>
		validateJournalHistory([event(1, "app.Recorded"), terminal(2)]),
	).toThrow(/journal.*begin/i);
});

it("refuses any record after the terminal outcome in the validated prefix", () => {
	expect(() =>
		validateJournalHistory([start(), terminal(2), terminal(3)]),
	).toThrow(/duplicate terminal/i);
	expect(() =>
		validateJournalHistory([start(), terminal(2), event(3, "app.Recorded")]),
	).toThrow(/after terminal/i);
});

it("rejects broken journal structure before a terminal result or replay callback", async () => {
	for (const events of [
		[start(), terminal(3)],
		[start(), { ...start(), seq: 2 }, terminal(3)],
		[event(1, "run.Other"), { ...start(), seq: 2 }, terminal(3)],
		[start(), terminal(2), event(3, "run.Other")],
	]) {
		let calls = 0;
		let writes = 0;
		const store = {
			readStream: async () => events,
			readBySeq: async () => null,
			append: async () => {
				writes++;
			},
		};
		const engine = createWorkflowEngine({ store });
		const workflow = defineWorkflow({
			name: "history",
			run: () => {
				calls++;
				return "unexpected";
			},
		});
		const replay = {
			name: "history",
			initialState: () => {
				calls++;
				return null;
			},
			execute: async () => {
				calls++;
				return null;
			},
		};
		await expect(engine.resume(workflow, "history", null)).rejects.toThrow(
			/journal/i,
		);
		await expect(replayRun(store, "history", replay, null)).rejects.toThrow(
			/journal/i,
		);
		expect(calls).toBe(0);
		expect(writes).toBe(0);
		expect(await engine.journal("history")).toHaveLength(events.length);
	}
});

it("rejects unknown reserved records", async () => {
	const events = [start(), event(2, "run.Future"), terminal(3)];
	expect(() => validateJournalHistory(events)).toThrow(
		"unknown reserved workflow journal event type",
	);
	expect(() => readReplayCommandTree(events, "history")).toThrow(
		"unknown reserved workflow journal event type",
	);
	const store = {
		readStream: async () => events,
		readBySeq: async () => null,
		append: async () => {},
	};
	const workflow = defineWorkflow({ name: "history", run: () => "new" });
	const engine = createWorkflowEngine({ store });
	await expect(engine.resume(workflow, "history", null)).rejects.toThrow(
		/journal/i,
	);
	await expect(
		replayRun(store, "history", engine.toReplayDefinition(workflow), null),
	).rejects.toThrow(/journal/i);
});

it("refuses invalid event types before running a workflow", async () => {
	for (const invalid of ["", 4, null, Object("app.Recorded")]) {
		let calls = 0;
		const invalidEvent = event(2, "app.Recorded");
		Object.defineProperty(invalidEvent, "type", {
			value: invalid,
			enumerable: true,
		});
		const events = [start(), invalidEvent];
		const store = {
			readStream: async () => events,
			readBySeq: async () => null,
			append: async () => {},
		};
		const workflow = defineWorkflow({
			name: "history",
			run: () => {
				calls++;
				return null;
			},
		});
		await expect(
			createWorkflowEngine({ store }).resume(workflow, "history", null),
		).rejects.toThrow(/journal.*type/i);
		expect(calls).toBe(0);
	}
});

it("rejects a damaged initial read after claiming a fresh run", async () => {
	const durable = createInMemoryEventStore();
	let calls = 0;
	const store = {
		...durable,
		readStream: async (id: string) => {
			const events = await durable.readStream(id);
			return [...events, terminal(3)];
		},
	};
	const workflow = defineWorkflow({
		name: "history",
		run: () => {
			calls++;
			return null;
		},
	});
	await expect(
		createWorkflowEngine({ store }).start(workflow, null, { runId: "history" }),
	).rejects.toThrow(/journal.*sequence/i);
	expect(calls).toBe(0);
	expect(await durable.readStream(streamId)).toHaveLength(1);
});

it("rejects missing interior records across generated histories", async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 8 }), async (count) => {
			const events = [start()];
			for (let index = 0; index < count; index++) {
				events.push({
					...event(index + 2, "app.Recorded"),
					meta: {
						workflowEmit: {
							index,
							parentStepIndex: null,
							nullPayload: false,
						},
					},
				});
			}
			events.push(terminal(count + 2));
			const store = {
				readStream: async () => events,
				readBySeq: async () => null,
				append: async () => {},
			};
			const workflow = defineWorkflow({ name: "history", run: () => "new" });
			await expect(
				createWorkflowEngine({ store }).resume(workflow, "history", null),
			).resolves.toMatchObject({ result: "recorded" });
			for (let removed = 1; removed <= count; removed++) {
				const broken = events.filter((_, index) => index !== removed);
				await expect(
					createWorkflowEngine({
						store: { ...store, readStream: async () => broken },
					}).resume(workflow, "history", null),
				).rejects.toThrow(/journal/i);
			}
		}),
		{ seed: 614619, numRuns: 60 },
	);
});

function startedFact(commandTreeVersion?: JsonValue): JsonBag {
	const data: JsonBag = { args: null, workflowName: "history", seed: "seed" };
	if (commandTreeVersion !== undefined)
		data.commandTreeVersion = commandTreeVersion;
	return data;
}

it("accepts commandTreeVersion 1, 2, and 3 on run.Started without returning it", async () => {
	for (const commandTreeVersion of [1, 2, 3]) {
		expect(parseRunStartedFact(startedFact(commandTreeVersion))).toEqual({
			args: null,
			seed: "seed",
			workflowName: "history",
		});
	}
	let calls = 0;
	const events = [{ ...start(), data: startedFact(3) }, terminal(2)];
	expect(() => validateJournalHistory(events)).not.toThrow();
	const store = {
		readStream: async () => events,
		readBySeq: async () => null,
		append: async () => {},
	};
	const workflow = defineWorkflow({
		name: "history",
		run: () => {
			calls++;
			return "new";
		},
	});
	await expect(
		createWorkflowEngine({ store }).resume(workflow, "history", null),
	).resolves.toMatchObject({ result: "recorded" });
	await expect(
		replayRun(
			store,
			"history",
			{
				name: "history",
				initialState: () => {
					calls++;
					return null;
				},
				execute: async () => {
					calls++;
					return null;
				},
			},
			null,
		),
	).resolves.toMatchObject({ state: null });
	expect(calls).toBe(2);
	expect(() =>
		parseRunStartedFact({
			args: null,
			seed: "seed",
			commandTreeVersion: 3,
		}),
	).toThrow(/workflow name missing/);
});

it("rejects an unsupported or non-numeric commandTreeVersion", async () => {
	for (const commandTreeVersion of [4, "3", true, null]) {
		expect(() => parseRunStartedFact(startedFact(commandTreeVersion))).toThrow(
			/unsupported workflow command tree version/,
		);
	}
	for (const commandTreeVersion of [4, "3"]) {
		let calls = 0;
		const events = [
			{ ...start(), data: startedFact(commandTreeVersion) },
			terminal(2),
		];
		const store = {
			readStream: async () => events,
			readBySeq: async () => null,
			append: async () => {},
		};
		const workflow = defineWorkflow({
			name: "history",
			run: () => {
				calls++;
				return "new";
			},
		});
		await expect(
			createWorkflowEngine({ store }).resume(workflow, "history", null),
		).rejects.toThrow(/unsupported workflow command tree version/);
		await expect(
			replayRun(
				store,
				"history",
				{
					name: "history",
					initialState: () => {
						calls++;
						return null;
					},
					execute: async () => {
						calls++;
						return null;
					},
				},
				null,
			),
		).rejects.toThrow(/unsupported workflow command tree version/);
		expect(calls).toBe(0);
	}
});

it("accepts run.SleepDeadlineSet and run.HookResumed without treating them as unknown", async () => {
	const events = [
		{ ...start(), data: startedFact(3) },
		{
			...event(2, "run.SleepScheduled"),
			data: {
				delayMs: 10,
				index: 0,
				parentStepIndex: null,
				scheduledAtMs: 1_000,
				deadlineMs: 1_010,
			},
		},
		{
			...event(3, "run.SleepDeadlineSet"),
			data: { index: 0, scheduledAtMs: 1_000, deadlineMs: 1_200 },
		},
		{
			...event(4, "run.HookResumed"),
			data: { payload: { ok: true } },
		},
		{
			...event(5, "run.SleepCompleted"),
			data: { index: 0, completedAtMs: 1_200 },
		},
		terminal(6),
	];
	expect(() => validateJournalHistory(events, "history")).not.toThrow();
	const tree = readReplayCommandTree(events, "history");
	expect(tree.sleeps.get(0)).toMatchObject({
		deadlineMs: 1_200,
		completed: true,
	});
	expect(tree.roots.map((command) => command.kind)).toEqual(["sleep"]);
	let calls = 0;
	const store = {
		readStream: async () => events,
		readBySeq: async () => null,
		append: async () => {},
	};
	const workflow = defineWorkflow({
		name: "history",
		run: () => {
			calls++;
			return "new";
		},
	});
	await expect(
		createWorkflowEngine({ store }).resume(workflow, "history", null),
	).resolves.toMatchObject({ result: "recorded" });
	await expect(
		replayRun(
			store,
			"history",
			{
				name: "history",
				initialState: () => null,
				execute: async (ctx) => {
					calls++;
					await ctx.sleep(10);
					expect(ctx.resumeHook(null)).toEqual({ ok: true });
					return null;
				},
			},
			null,
		),
	).resolves.toMatchObject({ state: null });
	expect(calls).toBe(1);

	const skipped = [
		start(),
		{
			...event(2, "run.SleepScheduled"),
			data: {
				delayMs: 5,
				index: 0,
				scheduledAtMs: 10,
				deadlineMs: 15,
			},
		},
		{ ...event(3, "run.SleepDeadlineSet"), data: { index: 4, deadlineMs: 99 } },
		{
			...event(4, "run.SleepDeadlineSet"),
			data: { index: 0, deadlineMs: "later" },
		},
		{ ...event(5, "run.HookResumed"), data: null },
		{
			...event(6, "run.SleepCompleted"),
			data: { index: 0, completedAtMs: 15 },
		},
		terminal(7),
	];
	expect(() => validateJournalHistory(skipped)).not.toThrow();
	expect(
		readReplayCommandTree(skipped, "history").sleeps.get(0)?.deadlineMs,
	).toBe(15);
});
