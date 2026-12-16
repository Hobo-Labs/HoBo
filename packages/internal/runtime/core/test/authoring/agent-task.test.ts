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
