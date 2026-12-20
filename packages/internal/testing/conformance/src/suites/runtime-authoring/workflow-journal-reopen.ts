import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventInput, EventStore } from "@hobo/core";
import { isJsonObject } from "@hobo/core/json";
import {
	createWorkflowEngine,
	defineWorkflow,
	workflowName,
	workflowRunId,
} from "@hobo/runtime-core";
import {
	createEventStoreReader,
	type EventStoreReader,
	type EventStoreWriter,
	replayRun,
} from "@hobo/runtime-core/replay";
import { expect, it } from "vitest";

export interface ReopenableEventStore extends EventStore {
	close(): void;
}

export type OpenReopenableEventStore = (
	dataDir: string,
) => ReopenableEventStore;

interface ReopenableJournal {
	readonly writer: EventStoreWriter;
	reader(): EventStoreReader;
	reopen(): void;
}

async function withReopenableJournal(
	openStore: OpenReopenableEventStore,
	prefix: string,
	actorId: string,
	use: (journal: ReopenableJournal) => Promise<void>,
): Promise<void> {
	const directory = mkdtempSync(join(tmpdir(), prefix));
	let durable = openStore(directory);
	const reader = () => createEventStoreReader(durable);
	const writer: EventStoreWriter = {
		readStream: (streamId) => reader().readStream(streamId),
		readBySeq: (streamId, seq) => reader().readBySeq(streamId, seq),
		async append(event, expectedSeq) {
			if (expectedSeq === undefined)
				throw new Error("expected sequence required");
			const input: EventInput = { type: event.type, data: event.data };
			if (event.v !== undefined) input.v = event.v;
			if (event.meta !== undefined) input.meta = event.meta;
			await durable.append(event.streamId, [input], {
				expectedSeq,
				actor: { kind: "system", id: actorId },
				tenant: actorId,
			});
		},
	};
	try {
		await use({
			writer,
			reader,
			reopen() {
				durable.close();
				durable = openStore(directory);
			},
		});
	} finally {
		durable.close();
		rmSync(directory, { recursive: true, force: true });
	}
}

export function workflowJournalReopenSuite(
	openStore: OpenReopenableEventStore,
): void {
	it("persists parent provenance", async () => {
		await withReopenableJournal(
			openStore,
			"hobo-command-parent-",
			"parent-test",
			async (journal) => {
				const wf = defineWorkflow({
					name: workflowName("parent-persistence"),
					async run(ctx) {
						return ctx.step("parent", () => ctx.step("child", () => 1));
					},
				});
				await createWorkflowEngine({ store: journal.writer }).start(wf, null, {
					runId: workflowRunId("parent"),
				});
				journal.reopen();
				const events = await journal.reader().readStream("run/parent");
				const scheduled = events.filter(
					(event) => event.type === "run.StepScheduled",
				);
				expect(scheduled.map((event) => event.data)).toEqual([
					{ name: "parent", index: 0, parentStepIndex: null },
					{ name: "child", index: 1, parentStepIndex: 0 },
				]);
			},
		);
	});

	it("persists concurrent steps in order", async () => {
		await withReopenableJournal(
			openStore,
			"hobo-workflow-append-",
			"append-test",
			async (journal) => {
				const wf = defineWorkflow({
					name: workflowName("sqlite-parallel"),
					async run(ctx) {
						return Promise.all([
							ctx.step("a", () => 1),
							ctx.step("b", () => 2),
						]);
					},
				});
				const result = await createWorkflowEngine({
					store: journal.writer,
				}).start(wf, null, { runId: workflowRunId("sqlite") });
				expect(result.result).toEqual([1, 2]);
				journal.reopen();
				const events = await journal.reader().readStream("run/sqlite");
				expect(events.map((event) => event.seq)).toEqual(
					events.map((_, index) => index + 1),
				);
				expect(events.at(-1)?.type).toBe("run.Completed");
			},
		);
	});

	it.each([null, { value: 1 }])(
		"reuses event metadata after the append response is lost (payload: %s)",
		async (payload) => {
			await withReopenableJournal(
				openStore,
				"hobo-event-resume-",
				"event-resume",
				async (journal) => {
					let fail = true;
					const writer: EventStoreWriter = {
						...journal.writer,
						async append(event, expectedSeq) {
							const lostResponse = event.type === "app.Recorded" && fail;
							if (lostResponse) fail = false;
							await journal.writer.append(event, expectedSeq);
							if (lostResponse) throw new Error("event response lost");
						},
					};
					const wf = defineWorkflow({
						name: workflowName("sqlite-event-resume"),
						async run(ctx) {
							const seq = await ctx.emit("app.Recorded", payload);
							return ctx.step("later", () => seq);
						},
					});
					await expect(
						createWorkflowEngine({ store: writer }).start(wf, null, {
							runId: workflowRunId("sqlite-event"),
						}),
					).rejects.toThrow("event response lost");
					journal.reopen();
					const engine = createWorkflowEngine({ store: writer });
					expect(
						(await engine.resume(wf, workflowRunId("sqlite-event"), null))
							.result,
					).toBe(2);
					expect(
						(await engine.journal(workflowRunId("sqlite-event"))).filter(
							(event) => event.type === "app.Recorded",
						),
					).toHaveLength(1);
				},
			);
		},
	);

	it("recovers a completed nested parent", async () => {
		await withReopenableJournal(
			openStore,
			"hobo-nested-resume-",
			"resume-test",
			async (journal) => {
				let fail = true;
				const writer: EventStoreWriter = {
					...journal.writer,
					async append(event, expectedSeq) {
						if (
							event.type === "run.StepScheduled" &&
							isJsonObject(event.data) &&
							event.data.name === "later" &&
							fail
						) {
							fail = false;
							throw new Error("stopped before later");
						}
						await journal.writer.append(event, expectedSeq);
					},
				};
				let effects = 0;
				const wf = defineWorkflow({
					name: workflowName("sqlite-nested-resume"),
					async run(ctx) {
						const first = await ctx.step("parent", () =>
							ctx.step("child", () => {
								effects++;
								return 3;
							}),
						);
						return first + (await ctx.step("later", () => 4));
					},
				});
				await expect(
					createWorkflowEngine({ store: writer }).start(wf, null, {
						runId: workflowRunId("sqlite-nested"),
					}),
				).rejects.toThrow("stopped before later");
				journal.reopen();
				expect(
					(
						await createWorkflowEngine({ store: writer }).resume(
							wf,
							workflowRunId("sqlite-nested"),
							null,
						)
					).result,
				).toBe(7);
				expect(effects).toBe(1);
			},
		);
	});

	it("uses the persisted sleep deadline", async () => {
		await withReopenableJournal(
			openStore,
			"hobo-workflow-sleep-",
			"timer-test",
			async (journal) => {
				let now = 1_000;
				const clock = {
					now: () => new Date(now).toISOString(),
					nowMs: () => now,
				};
				const wf = defineWorkflow({
					name: workflowName("sqlite-timer"),
					async run(ctx) {
						await ctx.sleep(10);
						return now;
					},
				});
				const first = createWorkflowEngine({
					store: journal.writer,
					clock,
					wait: async () => {
						throw new Error("host stopped");
					},
				});
				await expect(
					first.start(wf, null, { runId: workflowRunId("sqlite") }),
				).rejects.toThrow("host stopped");
				journal.reopen();
				now += 4;
				const waits: number[] = [];
				const restarted = createWorkflowEngine({
					store: journal.writer,
					clock,
					wait: async (delay) => {
						waits.push(delay);
						now += delay;
					},
				});
				expect(
					(await restarted.resume(wf, workflowRunId("sqlite"), null)).result,
				).toBe(1_010);
				expect(waits).toEqual([6]);
			},
		);
	});

	it("replays nested steps", async () => {
		await withReopenableJournal(
			openStore,
			"hobo-tree-replay-",
			"tree-test",
			async (journal) => {
				let effects = 0;
				const wf = defineWorkflow({
					name: workflowName("sqlite-tree"),
					async run(ctx) {
						const nested = await ctx.step("parent", () =>
							ctx.step("child", () => {
								effects++;
								return 1;
							}),
						);
						return (
							nested +
							(await ctx.step("after", () => {
								effects++;
								return 2;
							}))
						);
					},
				});
				const engine = createWorkflowEngine({ store: journal.writer });
				const live = await engine.start(wf, null, {
					runId: workflowRunId("sqlite-tree"),
				});
				journal.reopen();
				const replay = await replayRun(
					journal.reader(),
					live.runId,
					engine.toReplayDefinition(wf),
					null,
				);
				expect(replay.state).toBe(3);
				expect(effects).toBe(2);
			},
		);
	});
}
