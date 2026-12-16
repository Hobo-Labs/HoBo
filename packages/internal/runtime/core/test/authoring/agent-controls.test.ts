import { describe, expect, it, vi } from "vitest";
import type {
	AgentCapacity,
	AgentDelivery,
	AgentRoute,
	AgentTask,
} from "../../src/_generated/cue/data_models/types.js";
import { createAgentBudget } from "../../src/agent-budget.js";
import { agentTaskDigest, registerAgentRole } from "../../src/agent-task.js";
import { createAgentWorker } from "../../src/agent-worker.js";
import { createWorkflowEngine } from "../../src/workflow.js";

const task: AgentTask = {
	tenant: "tenant",
	principal: "developer",
	owner: "team",
	trigger: "review-1",
	role: "review",
	version: "v1",
	target: "org/repo",
	revision: "a".repeat(40),
	policy: "p1",
	context: "b".repeat(64),
	deadline: 5000,
	maxAttempts: 2,
	maxTokens: 100,
};
const claim: AgentDelivery = {
	version: "v1",
	worker: "host",
	epoch: 1,
	taskDigest: agentTaskDigest(task),
	leaseUntil: 1000,
};
const route: AgentRoute = { provider: "first", billing: "subscription" };
const request: AgentCapacity = {
	concurrent: 1,
	tokens: 80,
	toolCalls: 2,
	attempts: 1,
	contextBytes: 100,
	durationMs: 200,
	spendMicros: 0,
};
function budget() {
	return createAgentBudget({
		nowMs: () => 20,
		permit: (_, r) => r.billing === "subscription",
		limit: () => ({
			...request,
			attempts: 4,
			durationMs: 1000,
			contextBytes: 500,
			toolCalls: 10,
			tokens: 250,
		}),
	});
}
function host() {
	const evidence = {
		tenant: task.tenant,
		target: task.target,
		revision: task.revision,
		digest: "c".repeat(64),
		capturedAt: 10,
		source: "snapshot",
	};
	const proposal = {
		taskDigest: claim.taskDigest,
		action: "report",
		target: task.target,
		revision: task.revision,
		policy: task.policy,
		evidenceDigest: evidence.digest,
		expiresAt: 900,
		reversal: "withdraw",
		intentDigest: "d".repeat(64),
	};
	const reason = vi.fn(async () => proposal);
	const runtime = registerAgentRole(
		{
			role: task.role,
			version: task.version,
			profile: "reasoning",
			capabilities: ["report"],
		},
		{
			engine: createWorkflowEngine(),
			nowMs: () => 20,
			authorize: async () => evidence,
			reason,
		},
	);
	const worker = createAgentWorker({
		worker: claim.worker,
		capacity: 1,
		runtime,
		nowMs: () => 20,
		verify: (delivery, _, signature) =>
			delivery.epoch === 1 && signature[0] === 42,
	});
	return { worker, reason };
}

describe("agent budget", () => {
	it("reserves all scopes atomically and refunds only reported unused capacity", () => {
		const pool = budget();
		const pending = pool.reserve(task, route, request);
		expect(() =>
			pool.reserve({ ...task, trigger: "different" }, route, request),
		).toThrow();
		const usage = { ...request, tokens: 20, concurrent: 0 };
		expect(pending.settle(usage).kind).toBe("subscription");
		expect(() => pending.settle(usage)).toThrow();
		expect(pool.reserve(task, route, request).settle(null).kind).toBe(
			"unknown",
		);
		expect(() => pool.reserve(task, route, request)).toThrow();
		expect(
			pool
				.reserve({ ...task, trigger: "different" }, route, request)
				.settle(null).kind,
		).toBe("unknown");
	});
	it("isolates throttled providers and refuses changes to billing", () => {
		const pool = budget();
		pool.throttle(route, 40);
		pool.throttle(route, 5);
		expect(() => pool.reserve(task, route, request)).toThrow("cooling");
		expect(() =>
			pool.reserve(
				task,
				{ provider: "backup", billing: "metered" },
				{ ...request, spendMicros: 1 },
			),
		).toThrow();
		pool.reserve(task, { ...route, provider: "backup" }, request).settle(null);
	});
});

describe("agent worker lifecycle", () => {
	const proof = new Uint8Array([42]);
	it("checks delivery proof, enrollment and heartbeat before duplicate-safe reasoning", async () => {
		const { worker, reason } = host();
		expect(() => worker.receive(task, claim, proof)).toThrow();
		worker.setConnected(true);
		expect(() => worker.receive(task, claim, new Uint8Array())).toThrow();
		expect(() => worker.receive(task, { ...claim, epoch: 2 }, proof)).toThrow();
		const run = worker.receive(task, claim, proof);
		expect(worker.receive(task, claim, proof)).toBe(run);
		expect(worker.status().ready).toBe(false);
		expect((await run).status).toBe("completed");
		worker.setConnected(false);
		worker.setConnected(true);
		await worker.receive(task, claim, proof);
		expect(reason).toHaveBeenCalledOnce();
	});
	it("fences outstanding guards on stop and refuses new work during drain", async () => {
		const { worker } = host();
		worker.setConnected(true);
		worker.setWrites(true);
		const guard = worker.writeGuard(task, claim, proof);
		expect(guard()).toBe(true);
		worker.setWrites(false);
		worker.setWrites(true);
		expect(guard()).toBe(false);
		const run = worker.receive(task, claim, proof);
		await worker.drain();
		expect((await run).status).toBe("completed");
		expect(worker.status().writable).toBe(false);
		expect(() => worker.receive(task, claim, proof)).toThrow();
	});
});

import { budgetedAgentReasoning } from "../../src/agent-budget.js";

it("charges an interrupted inference once and releases capacity conservatively", async () => {
	const infer = vi.fn(async () => {
		throw new Error("service offline");
	});
	const reason = budgetedAgentReasoning({
		budget: budget(),
		route,
		estimate: () => request,
		infer,
	});
	const signal = new AbortController().signal;
	const evidence = {
		tenant: task.tenant,
		target: task.target,
		revision: task.revision,
		digest: "c".repeat(64),
		capturedAt: 10,
		source: "snapshot",
	};
	await expect(reason(task, evidence, signal)).rejects.toThrow("offline");
	await expect(reason(task, evidence, signal)).rejects.toThrow(
		"budget exhausted",
	);
	await expect(
		reason({ ...task, trigger: "retry" }, evidence, signal),
	).rejects.toThrow("offline");
	expect(infer).toHaveBeenCalledTimes(2);
});
