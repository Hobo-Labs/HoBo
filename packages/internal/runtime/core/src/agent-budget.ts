import {
	parseAgentCapacity,
	parseAgentRoute,
	parseAgentTask,
} from "./_generated/cue/data_models/parse.js";
import type {
	AgentCapacity,
	AgentRoute,
	AgentTask,
} from "./_generated/cue/data_models/types.js";
import { type AgentTaskPorts, agentTaskDigest } from "./agent-task.js";
import { FatalError } from "./errors.js";

export interface AgentBudgetPolicy {
	nowMs(): number;
	permit(task: Readonly<AgentTask>, route: Readonly<AgentRoute>): boolean;
	limit(
		scope: "tenant" | "target" | "role" | "task" | "provider",
		task: Readonly<AgentTask>,
		route: Readonly<AgentRoute>,
	): AgentCapacity;
}

const fields = [
	"attempts",
	"tokens",
	"contextBytes",
	"toolCalls",
	"durationMs",
	"spendMicros",
	"concurrent",
] as const;

function combine(
	prev: AgentCapacity | undefined,
	amount: AgentCapacity,
	factor: number,
) {
	const next = { ...amount };
	for (const key of fields) {
		next[key] = (prev?.[key] ?? 0) + factor * amount[key];
	}
	return parseAgentCapacity(next);
}

export function createAgentBudget(policy: AgentBudgetPolicy) {
	const usage = new Map<string, AgentCapacity>();
	const cooldown = new Map<string, number>();
	function reserve(
		value: AgentTask,
		destination: AgentRoute,
		amount: AgentCapacity,
	) {
		const task = parseAgentTask(value);
		const route = parseAgentRoute(destination);
		const request = parseAgentCapacity(amount);
		const now = policy.nowMs();
		const digest = agentTaskDigest(task);
		const scopes = [
			["tenant", task.tenant],
			["target", task.tenant, task.target],
			["role", task.tenant, task.role],
			["task", digest],
			["provider", route.provider],
		] as const;
		if (
			!Number.isSafeInteger(now) ||
			now <= 0 ||
			request.durationMs < 1 ||
			task.deadline - now < request.durationMs ||
			request.attempts !== 1 ||
			request.concurrent !== 1 ||
			request.tokens < 1 ||
			(route.billing === "subscription" && request.spendMicros !== 0) ||
			(route.billing === "metered" && request.spendMicros === 0) ||
			policy.permit(task, route) !== true
		)
			throw new FatalError("agent budget denied");
		if (now < (cooldown.get(route.provider) ?? 0))
			throw new FatalError("provider cooling down");
		const limits = scopes.map((scope) =>
			parseAgentCapacity(policy.limit(scope[0], task, route)),
		);
		const changes = scopes.map((scope, i) => {
			const key = JSON.stringify(scope);
			const next = combine(usage.get(key), request, 1);
			const limit = limits[i];
			if (
				!limit ||
				fields.some((field) => next[field] > limit[field]) ||
				(scope[0] === "task" &&
					(next.tokens > task.maxTokens || next.attempts > task.maxAttempts))
			)
				throw new FatalError("agent budget exhausted");
			return { key, next };
		});
		for (const { key, next } of changes) usage.set(key, next);
		let closed = false;
		return {
			settle(reported: AgentCapacity | null) {
				if (closed) throw new FatalError("reservation already settled");
				const actual =
					reported === null
						? { ...request, concurrent: 0 }
						: parseAgentCapacity(reported);
				if (
					actual.concurrent !== 0 ||
					actual.attempts !== 1 ||
					fields.some((key) => actual[key] > request[key])
				)
					throw new FatalError("invalid usage receipt");
				const refund = combine(request, actual, -1);
				const settled = changes.map(({ key }) => ({
					key,
					next: combine(usage.get(key), refund, -1),
				}));
				for (const { key, next } of settled) usage.set(key, next);
				closed = true;
				return { kind: reported === null ? "unknown" : route.billing, actual };
			},
		};
	}
	return {
		reserve,
		throttle(route: AgentRoute, until: number) {
			const { provider } = parseAgentRoute(route);
			if (!Number.isSafeInteger(until) || until <= 0)
				throw new FatalError("invalid cooldown");
			cooldown.set(provider, Math.max(until, cooldown.get(provider) ?? 0));
		},
	};
}

export interface AgentInferenceBudget {
	budget: ReturnType<typeof createAgentBudget>;
	route: AgentRoute;
	estimate(task: Readonly<AgentTask>): AgentCapacity;
	infer(...args: Parameters<AgentTaskPorts["reason"]>): Promise<{
		proposal: Awaited<ReturnType<AgentTaskPorts["reason"]>>;
		reported: AgentCapacity | null;
	}>;
}

export function budgetedAgentReasoning(
	provider: AgentInferenceBudget,
): AgentTaskPorts["reason"] {
	const route = parseAgentRoute(provider.route);
	return async (task, evidence, signal) => {
		signal.throwIfAborted();
		const reservation = provider.budget.reserve(
			task,
			route,
			provider.estimate(task),
		);
		let result: Awaited<ReturnType<AgentInferenceBudget["infer"]>>;
		try {
			result = await provider.infer(task, evidence, signal);
		} catch (error) {
			reservation.settle(null);
			throw error;
		}
		try {
			reservation.settle(result.reported);
		} catch {
			reservation.settle(null);
			throw new FatalError("invalid inference usage");
		}
		return result.proposal;
	};
}
