import { create, fromBinary, toBinary, toJson } from "@bufbuild/protobuf";
import { describe, expect, it, vi } from "vitest";
import { AgentTaskSchema } from "../../src/_generated/agent_task_pb.js";
import {
	parseAgentDefinition,
	parseAgentTask,
} from "../../src/_generated/cue/data_models/parse.js";
import {
	advanceAgentCheckpoint,
	initialAgentCheckpoint,
} from "../../src/agent-checkpoint.js";
import {
	type AgentApproval,
	agentProposalDigest,
	agentTaskDigest,
	checkAgentApproval,
	registerAgentRole,
} from "../../src/agent-task.js";
import { createWorkflowEngine } from "../../src/workflow.js";

function fixture(role = "ci.review", revision = "b".repeat(40)): AgentApproval {
	const task = {
		tenant: "tenant",
		principal: "developer",
		owner: "team",
		trigger: "delivery-1",
		role,
		version: "v1",
		target: "org/repo",
		revision,
		policy: "p1",
		context: "a".repeat(64),
		deadline: 10000,
		maxAttempts: 1,
		maxTokens: 100,
	};
	const evidence = {
		tenant: task.tenant,
		target: task.target,
		revision,
		digest: "e".repeat(64),
		capturedAt: 10,
		source: "snapshot",
	};
	const proposal = {
		taskDigest: agentTaskDigest(task),
		action: "report",
		target: task.target,
		revision,
		policy: task.policy,
		evidenceDigest: evidence.digest,
		expiresAt: 9000,
		reversal: "withdraw",
		intentDigest: "c".repeat(64),
	};
	return {
		task,
		role: {
			role,
			version: "v1",
			capabilities: ["report"],
			profile: "operation",
		},
		evidence,
		proposal,
		decision: {
			principal: "reviewer",
			proposalDigest: agentProposalDigest(proposal),
			decision: "approve",
			policy: task.policy,
			expiresAt: 8000,
		},
	};
}

describe("agent task contracts", () => {
	it.each([
		["ci.review", 40],
		["ci.conflict", 40],
		["cd.incident", 64],
	] as const)(
		"round-trips %s and replays a single proposal",
		async (role, length) => {
			const {
				task,
				evidence,
				proposal,
				role: definition,
			} = fixture(role, "b".repeat(length));
			const bytes = toBinary(AgentTaskSchema, create(AgentTaskSchema, task));
			const extended = new Uint8Array([...bytes, 0x80, 0x01, 0x02]);
			const message = fromBinary(AgentTaskSchema, extended);
			expect(toBinary(AgentTaskSchema, message)).toEqual(extended);
			expect(parseAgentTask(toJson(AgentTaskSchema, message))).toEqual(task);
			const engine = createWorkflowEngine();
			const reason = vi.fn(async () => proposal);
			const ports = {
				engine,
				nowMs: () => 20,
				authorize: async () => evidence,
				reason,
			};
			const runtime = registerAgentRole(definition, ports);
			const run = runtime.submit(task);
			expect(runtime.submit({ ...task })).toBe(run);
			expect((await run).result).toEqual(proposal);
			const events = await runtime.inspect(task);
			expect(
				(await registerAgentRole(definition, ports).resume(task)).result,
			).toEqual(proposal);
			expect(await runtime.inspect(task)).toEqual(events);
			expect(reason).toHaveBeenCalledTimes(1);
		},
	);
	it("rejects extra credentials, wildcard scope, missing revision and oversized identifiers", () => {
		const { task, role } = fixture();
		for (const input of [
			{ ...task, credentials: "secret" },
			{ ...task, revision: "main" },
			{ ...task, target: "a".repeat(193) },
		])
			expect(() => parseAgentTask(input)).toThrow();
		expect(() =>
			parseAgentDefinition({ ...role, capabilities: ["*"] }),
		).toThrow();
	});
	it("denies cross-tenant and expired tasks before reasoning", async () => {
		const { task, role, evidence } = fixture();
		const reason = vi.fn(async () => fixture().proposal);
		const runtime = registerAgentRole(role, {
			engine: createWorkflowEngine(),
			nowMs: () => 20,
			authorize: async () => ({ ...evidence, tenant: "other" }),
			reason,
		});
		expect((await runtime.submit(task)).status).toBe("failed");
		expect((await runtime.submit({ ...task, deadline: 20 })).status).toBe(
			"failed",
		);
		expect(reason).not.toHaveBeenCalled();
	});
	it("discards cancelled results and malformed output without journaling secrets", async () => {
		const { task, role, evidence, proposal } = fixture();
		const runtime = registerAgentRole(role, {
			engine: createWorkflowEngine(),
			nowMs: () => 20,
			authorize: async () => evidence,
			reason: async () => ({ ...proposal, credential: "hidden" }),
		});
		const run = runtime.submit(task);
		expect(runtime.cancel(task)).toBe(true);
		expect((await run).status).toBe("failed");
		const next = { ...task, trigger: "another" };
		expect((await runtime.submit(next)).status).toBe("failed");
		expect(JSON.stringify(await runtime.inspect(next))).not.toContain("hidden");
	});
	it("binds independent approval to immutable intent, policy, evidence, target and deadline", () => {
		const input = fixture();
		expect(checkAgentApproval(input, 20)).toBe(input.decision.proposalDigest);
		expect(() => checkAgentApproval(input, 8000)).toThrow();
		for (const change of [
			{ intentDigest: "d".repeat(64) },
			{ revision: "a".repeat(40) },
			{ policy: "p2" },
			{ action: "delete" },
			{ evidenceDigest: "a".repeat(64) },
		])
			expect(() =>
				checkAgentApproval(
					{ ...input, proposal: { ...input.proposal, ...change } },
					20,
				),
			).toThrow();
		for (const principal of [input.task.principal, input.task.owner])
			expect(() =>
				checkAgentApproval(
					{ ...input, decision: { ...input.decision, principal } },
					20,
				),
			).toThrow();
	});
	it("fences stale workers, reauthorizes after suspension and never redispatches during verification", () => {
		const { task } = fixture();
		const initial = initialAgentCheckpoint(task);
		const path = [
			"authorizing",
			"ready",
			"running",
			"suspended",
			"authorizing",
			"ready",
			"running",
			"proposed",
			"executing",
			"verifying",
			"completed",
		] as const;
		let head = initial;
		for (const phase of path) {
			const next = advanceAgentCheckpoint(head, head, phase, task.context);
			expect(() =>
				advanceAgentCheckpoint(next, head, phase, task.context),
			).toThrow();
			if (phase === "verifying")
				expect(() =>
					advanceAgentCheckpoint(next, next, "executing", task.context),
				).toThrow();
			head = next;
		}
		expect(head.epoch).toBe(2);
		expect(() =>
			advanceAgentCheckpoint(head, head, "cancelled", task.context),
		).toThrow();
		const cancelled = advanceAgentCheckpoint(
			initial,
			initial,
			"cancelled",
			task.context,
		);
		expect(() =>
			advanceAgentCheckpoint(cancelled, cancelled, "authorizing", task.context),
		).toThrow();
	});
});

import type { AgentOperation } from "../../src/_generated/cue/data_models/types.js";
import {
	type AgentOperationPorts,
	executeAgentOperation,
} from "../../src/agent-operation.js";
import { createInMemoryEventStore } from "../../src/replay/store.js";

function receipt(lease: AgentOperation) {
	return {
		proposalDigest: lease.proposalDigest,
		operationDigest: lease.operationDigest,
		receiptDigest: "f".repeat(64),
		recordedAt: 20,
	};
}
function worker(): AgentOperationPorts {
	return {
		store: createInMemoryEventStore(),
		nowMs: () => 20,
		leaseMs: 10,
		authorize: () => true,
		dispatch: async (_, lease) => receipt(lease),
		lookup: async (_, lease) => receipt(lease),
	};
}

describe("resource operation ledger", () => {
	it("serializes competing dispatches and returns a recorded receipt after restart", async () => {
		const ports = worker();
		const dispatch = vi.spyOn(ports, "dispatch");
		const input = fixture();
		const runs = await Promise.allSettled([
			executeAgentOperation(ports, input, "dispatch"),
			executeAgentOperation(ports, input, "dispatch"),
		]);
		expect(runs.filter((run) => run.status === "fulfilled")).toHaveLength(1);
		expect(
			(await executeAgentOperation({ ...ports }, input, "dispatch")).state,
		).toBe("confirmed");
		expect(dispatch).toHaveBeenCalledOnce();
	});
	it("requires read-only reconciliation after a lost response", async () => {
		const ports = worker();
		const dispatch = vi
			.spyOn(ports, "dispatch")
			.mockRejectedValueOnce(new Error("timeout"));
		const input = fixture();
		await expect(
			executeAgentOperation(ports, input, "dispatch"),
		).rejects.toThrow();
		ports.nowMs = () => 9001;
		await expect(
			executeAgentOperation(ports, input, "dispatch"),
		).rejects.toThrow();
		expect((await executeAgentOperation(ports, input, "reconcile")).state).toBe(
			"confirmed",
		);
		expect(dispatch).toHaveBeenCalledOnce();
	});
	it("fences a late acknowledgement after takeover even with a stale worker clock", async () => {
		const ports = worker();
		const input = fixture();
		ports.dispatch = async (_, lease) => {
			const newer = await executeAgentOperation(
				{ ...ports, nowMs: () => 31 },
				input,
				"reconcile",
			);
			expect(newer.epoch).toBeGreaterThan(lease.epoch);
			return receipt(lease);
		};
		await expect(
			executeAgentOperation(ports, input, "dispatch"),
		).rejects.toThrow("OCC");
	});
	it("rechecks revocation after reservation and fails closed on uncertain storage", async () => {
		for (const failStore of [true, false]) {
			const ports = worker();
			if (failStore)
				vi.spyOn(ports.store, "append").mockRejectedValueOnce(
					new Error("disk full"),
				);
			else
				ports.authorize = vi
					.fn()
					.mockReturnValueOnce(true)
					.mockReturnValue(false);
			const dispatch = vi.spyOn(ports, "dispatch");
			await expect(
				executeAgentOperation(ports, fixture(), "dispatch"),
			).rejects.toThrow();
			expect(dispatch).not.toHaveBeenCalled();
		}
	});
});

it("returns a failed attempt when an unresponsive inference port ignores cancellation", async () => {
	const { task, role, evidence } = fixture();
	const started = Promise.withResolvers<void>();
	const runtime = registerAgentRole(role, {
		engine: createWorkflowEngine(),
		nowMs: () => 20,
		authorize: async () => evidence,
		reason: async () => {
			started.resolve();
			return new Promise<never>(() => {});
		},
	});
	const run = runtime.submit(task);
	await started.promise;
	expect(runtime.cancel(task)).toBe(true);
	expect((await run).status).toBe("failed");
});

import { createAgentHistory } from "../../src/agent-history.js";

describe("checkpoint history and outbox", () => {
	it("upgrades a fact-only stream, resumes the projection and rejects downgraded or corrupt data", async () => {
		const { task } = fixture();
		const store = createInMemoryEventStore();
		const open = () =>
			createAgentHistory(
				{ store, authorize: () => true, nowMs: () => 20 },
				task,
			);
		const start = await open().inspect();
		const auth = advanceAgentCheckpoint(
			start,
			start,
			"authorizing",
			task.context,
		);
		const stream = `agent/history/${start.taskDigest}`;
		const first = {
			streamId: stream,
			seq: 1,
			id: auth.eventDigest,
			type: "agent.checkpoint.v1",
			data: { ...auth, eventDigest: task.context },
		};
		await store.append(first, 0);
		const next = await open().advance(auth, "ready", task.context);
		expect(await open().inspect()).toEqual(next);
		expect(await open().consume(start, 1)).toEqual([auth]);
		expect(await open().consume(auth, 100)).toEqual([next]);
		expect(await open().consume(next, 1)).toEqual([]);
		await expect(
			open().consume({ ...auth, state: "ready" }, 1),
		).rejects.toThrow("cursor");
		const second = await store.readBySeq(stream, 2);
		if (!second) throw new Error("missing event");
		for (const broken of [
			{ ...second, id: "invalid" },
			{ ...second, type: first.type },
			{ ...second, meta: {} },
			{ ...second, data: { ...next, epoch: 9 } },
		]) {
			vi.spyOn(store, "readStream").mockResolvedValueOnce([first, broken]);
			await expect(open().inspect()).rejects.toThrow();
		}
	});
	it("makes a checkpoint and its delivery one append under concurrency and lost acknowledgement", async () => {
		const { task } = fixture();
		const store = createInMemoryEventStore();
		const ports = { store, authorize: () => true, nowMs: () => 20 };
		const a = createAgentHistory(ports, task);
		const b = createAgentHistory(ports, task);
		const start = await a.inspect();
		const results = await Promise.allSettled([
			a.advance(start, "authorizing", task.context),
			b.advance(start, "cancelled", task.context),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		const head = await b.inspect();
		expect(await a.consume(start, 2)).toEqual([head]);
		expect(head.state).toBe("authorizing");
		const append = store.append.bind(store);
		vi.spyOn(store, "append")
			.mockRejectedValueOnce(new Error("disk full"))
			.mockImplementationOnce(async (e, seq) => {
				await append(e, seq);
				throw new Error("lost");
			});
		await expect(a.advance(head, "ready", task.context)).rejects.toThrow(
			"disk full",
		);
		expect(await b.consume(head, 1)).toEqual([]);
		await expect(a.advance(head, "ready", task.context)).rejects.toThrow(
			"lost",
		);
		await expect(b.advance(head, "ready", task.context)).rejects.toThrow(
			"stale",
		);
		expect(await b.consume(head, 2)).toEqual([await b.inspect()]);
	});
	it("rechecks owner, tenant and role and refuses late authorizations after suspension", async () => {
		const { task } = fixture();
		const store = createInMemoryEventStore();
		let now = 20;
		let valid = true;
		const open = (input: AgentApproval["task"]) =>
			createAgentHistory(
				{
					store,
					nowMs: () => now,
					authorize: (bound) =>
						valid &&
						bound.tenant === task.tenant &&
						bound.owner === task.owner &&
						bound.role === task.role,
				},
				input,
			);
		for (const mismatch of [
			{ tenant: "foreign" },
			{ owner: "foreign" },
			{ role: "wrong" },
		])
			await expect(open({ ...task, ...mismatch }).inspect()).rejects.toThrow(
				"denied",
			);
		const session = open(task);
		const start = await session.inspect();
		const auth = await session.advance(start, "authorizing", task.context);
		const pause = await session.advance(auth, "suspended", task.context);
		const fresh = await open(task).advance(pause, "authorizing", task.context);
		expect(fresh.epoch).toBe(2);
		await expect(session.advance(auth, "ready", task.context)).rejects.toThrow(
			"stale",
		);
		now = task.deadline;
		await expect(session.advance(fresh, "ready", task.context)).rejects.toThrow(
			"deadline",
		);
		await session.advance(fresh, "expired", task.context);
		const read = store.readStream.bind(store);
		vi.spyOn(store, "readStream").mockImplementationOnce(async (key) => {
			valid = false;
			return read(key);
		});
		await expect(session.consume(start, 1)).rejects.toThrow("denied");
	});
});

it("serializes CD and SRE on the same target and rejects stale or unrelated receipts", async () => {
	const ports = worker();
	const input = fixture("cd.rollout");
	const other = fixture("sre.response");
	const dispatch = vi.spyOn(ports, "dispatch");
	const result = await Promise.allSettled([
		executeAgentOperation(ports, input, "dispatch"),
		executeAgentOperation(ports, other, "dispatch"),
	]);
	expect(result.filter((r) => r.status === "fulfilled")).toHaveLength(1);
	expect(dispatch).toHaveBeenCalledOnce();
	await expect(executeAgentOperation(ports, other, "dispatch")).rejects.toThrow(
		"different approval",
	);
	const stale = worker();
	stale.dispatch = async (_, lease) => ({ ...receipt(lease), recordedAt: 19 });
	await expect(executeAgentOperation(stale, input, "dispatch")).rejects.toThrow(
		"fenced",
	);
});

it("leaves ambiguous reservations fenced after a crash before send, never retrying expired approval", async () => {
	const ports = worker();
	const input = fixture();
	const dispatch = vi.spyOn(ports, "dispatch");
	ports.nowMs = vi.fn().mockReturnValueOnce(20).mockReturnValue(8000);
	await expect(executeAgentOperation(ports, input, "dispatch")).rejects.toThrow(
		"fenced",
	);
	ports.lookup = async () => undefined;
	await expect(
		executeAgentOperation(ports, input, "reconcile"),
	).rejects.toThrow("unknown");
	await expect(executeAgentOperation(ports, input, "dispatch")).rejects.toThrow(
		"approval denied",
	);
	expect(dispatch).not.toHaveBeenCalled();
});

type Phase = ReturnType<typeof initialAgentCheckpoint>["state"];
const stop = [
	"denied",
	"failed",
	"superseded",
	"expired",
	"cancelled",
] as const;
const legal = {
	queued: ["authorizing", ...stop],
	authorizing: ["waiting", "ready", "suspended", ...stop],
	waiting: ["authorizing", ...stop],
	ready: ["running", "suspended", ...stop],
	running: ["proposed", "suspended", ...stop],
	proposed: ["executing", "completed", "suspended", ...stop],
	suspended: ["authorizing", ...stop],
	executing: ["verifying"],
	verifying: ["completed"],
	completed: [],
	cancelled: [],
	failed: [],
	denied: [],
	expired: [],
	superseded: [],
} satisfies Record<Phase, Phase[]>;

it("generates reachable checkpoints and checks every transition and stale cursor against the lifecycle model", () => {
	const { task } = fixture();
	const initial = initialAgentCheckpoint(task);
	const witnesses = new Map<Phase, typeof initial>([[initial.state, initial]]);
	for (const [phase, head] of witnesses) {
		for (const next of legal[phase]) {
			const after = advanceAgentCheckpoint(head, head, next, task.context);
			expect(after.sequence).toBe(head.sequence + 1);
			expect(after.epoch).toBe(
				head.epoch + Number(phase === "suspended" && next === "authorizing"),
			);
			expect(() =>
				advanceAgentCheckpoint(after, head, next, task.context),
			).toThrow("stale");
			if (!witnesses.has(next)) witnesses.set(next, after);
		}
	}
	expect(witnesses.size).toBe(Object.keys(legal).length);
	for (const [phase, head] of witnesses) {
		for (const next of witnesses.keys())
			if (!legal[phase].some((candidate) => candidate === next)) {
				expect(() =>
					advanceAgentCheckpoint(head, head, next, task.context),
				).toThrow("invalid agent transition");
			}
	}
});

it("rejects an approval expiring between reservation and send", async () => {
	const ports = worker();
	const input = fixture();
	input.decision.expiresAt = 21;
	ports.nowMs = vi.fn().mockReturnValueOnce(20).mockReturnValue(21);
	const dispatch = vi.spyOn(ports, "dispatch");
	await expect(executeAgentOperation(ports, input, "dispatch")).rejects.toThrow(
		"approval denied",
	);
	expect(dispatch).not.toHaveBeenCalled();
});
