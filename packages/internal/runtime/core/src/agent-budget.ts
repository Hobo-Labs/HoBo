import {
	parseAgentCapacity,
	parseAgentProposal,
	parseAgentRoute,
	parseAgentTask,
} from "./_generated/cue/data_models/parse.js";
import type {
	AgentCapacity,
	AgentRoute,
	AgentTask,
} from "./_generated/cue/data_models/types.js";
import {
	type AgentBudgetWindow,
	AgentBudgetWindowUnavailable,
	type BudgetState,
	memoryBudgetState,
	sqliteBudgetState,
} from "./agent-budget-window.js";
import {
	AgentProviderFailure,
	classifyFailure,
	createUsageMeasures,
} from "./agent-pressure.js";
import { type AgentTaskPorts, agentTaskDigest } from "./agent-task.js";
import { FatalError } from "./errors.js";

export interface AgentBudgetPolicy {
	nowMs(): number;
	permit(task: Readonly<AgentTask>, route: Readonly<AgentRoute>): boolean;
	consent?(
		task: Readonly<AgentTask>,
		previous: Readonly<AgentRoute>,
		next: Readonly<AgentRoute>,
	): boolean;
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
	return agentBudget(policy, memoryBudgetState());
}

export function openAgentBudgetWindow(
	policy: AgentBudgetPolicy,
	window: AgentBudgetWindow,
) {
	return agentBudget(policy, sqliteBudgetState(window));
}

function retryWindowWrite(write: () => void) {
	try {
		write();
	} catch (error) {
		if (!(error instanceof AgentBudgetWindowUnavailable)) throw error;
		try {
			write();
		} catch {
			throw error;
		}
	}
}

function agentBudget(policy: AgentBudgetPolicy, state: BudgetState) {
	const { atomic, admit, usage, billing, quota, cooldown } = state;
	const measures = createUsageMeasures();
	function reserve(
		value: AgentTask,
		destination: AgentRoute,
		amount: AgentCapacity,
		queuedAtMs?: number,
	) {
		const task = Object.freeze({ ...parseAgentTask(value) });
		const route = Object.freeze({ ...parseAgentRoute(destination) });
		const request = { ...parseAgentCapacity(amount) };
		const digest = agentTaskDigest(task);
		const quotaKey = JSON.stringify([
			task.tenant,
			route.provider,
			route.billing,
		]);
		const { changes, now, claim } = atomic(() => {
			const now = policy.nowMs();
			const prior = billing.get(digest);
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
				(queuedAtMs !== undefined &&
					(!Number.isSafeInteger(queuedAtMs) ||
						queuedAtMs < 0 ||
						queuedAtMs > now)) ||
				request.durationMs < 1 ||
				task.deadline - now < request.durationMs ||
				request.attempts !== 1 ||
				request.concurrent !== 1 ||
				request.tokens < 1 ||
				(route.billing === "subscription" && request.spendMicros !== 0) ||
				(route.billing === "metered" && request.spendMicros === 0) ||
				policy.permit(task, route) !== true ||
				(prior &&
					prior.billing !== route.billing &&
					policy.consent?.(task, prior, route) !== true)
			)
				throw new FatalError("agent budget denied");
			admit?.(now, request.durationMs);
			if (now < (quota.get(quotaKey) ?? 0))
				throw new FatalError("provider quota exhausted");
			if (now < (cooldown.get(route.provider) ?? 0))
				throw new FatalError("provider cooling down");
			const limits = scopes.map((scope) =>
				parseAgentCapacity(policy.limit(scope[0], task, route)),
			);
			const reserved = scopes.map((scope, i) => {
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
			for (const { key, next } of reserved) usage.set(key, next);
			billing.set(digest, route);
			return { changes: reserved, now, claim: state.hold?.() };
		});
		if (admit) {
			try {
				const committed = policy.nowMs();
				if (
					!Number.isSafeInteger(committed) ||
					committed < now ||
					task.deadline - committed < request.durationMs
				)
					throw new FatalError("agent budget reservation held");
				admit(committed, request.durationMs);
			} catch {
				throw new FatalError("agent budget reservation held");
			}
		}
		let closed = false;
		return {
			failure(error: AgentProviderFailure | Response | null) {
				if (closed) throw new FatalError("reservation already settled");
				const time = policy.nowMs();
				const clock = Number.isSafeInteger(time) && time >= now ? time : now;
				const normalized = classifyFailure(error, clock);
				if (normalized && normalized.reason !== "cancelled") {
					const isQuota = normalized.reason === "quota";
					const key = isQuota ? quotaKey : route.provider;
					const pool = isQuota ? quota : cooldown;
					const retry = normalized.retryAtMs;
					const until =
						retry !== undefined && Number.isSafeInteger(retry) && retry > clock
							? retry
							: isQuota
								? Number.MAX_SAFE_INTEGER
								: Math.min(
										Number.MAX_SAFE_INTEGER,
										clock + (normalized.reason === "rate" ? 60000 : 30000),
									);
					retryWindowWrite(() =>
						atomic(() => {
							claim?.check();
							pool.set(key, Math.max(until, pool.get(key) ?? 0));
						}),
					);
				}
				return normalized;
			},
			settle(reported: AgentCapacity | null, success = false) {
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
				atomic(() => {
					claim?.consume();
					const settled = changes.map(({ key }) => ({
						key,
						next: combine(usage.get(key), refund, -1),
					}));
					for (const { key, next } of settled) usage.set(key, next);
				});
				closed = true;
				measures.record(
					task.role,
					route,
					queuedAtMs === undefined ? undefined : now - queuedAtMs,
					reported === null ? null : actual,
					success,
				);
				return { kind: reported === null ? "unknown" : route.billing, actual };
			},
		};
	}
	return {
		reserve,
		measures: measures.read,
		throttle(route: AgentRoute, until: number) {
			const { provider } = parseAgentRoute(route);
			if (!Number.isSafeInteger(until) || until <= 0)
				throw new FatalError("invalid cooldown");
			atomic(() =>
				cooldown.set(provider, Math.max(until, cooldown.get(provider) ?? 0)),
			);
		},
	};
}

export interface AgentInferenceBudget {
	budget: ReturnType<typeof createAgentBudget>;
	route: AgentRoute;
	queuedAtMs?(task: Readonly<AgentTask>): number;
	estimate(task: Readonly<AgentTask>): AgentCapacity;
	infer(...args: Parameters<AgentTaskPorts["reason"]>): Promise<{
		proposal: Awaited<ReturnType<AgentTaskPorts["reason"]>>;
		reported: AgentCapacity | null;
	}>;
}

export function budgetedAgentReasoning(
	provider: AgentInferenceBudget,
): AgentTaskPorts["reason"] {
	const route = Object.freeze({ ...parseAgentRoute(provider.route) });
	return async (task, evidence, signal) => {
		if (signal.aborted) throw new FatalError("inference cancelled");
		let estimate: AgentCapacity;
		let queued: number | undefined;
		try {
			estimate = { ...parseAgentCapacity(provider.estimate(task)) };
			queued = provider.queuedAtMs?.(task);
		} catch {
			throw new FatalError("invalid inference estimate");
		}
		if (signal.aborted) throw new FatalError("inference cancelled");
		if (estimate.durationMs > 2147483647)
			throw new FatalError("invalid inference duration");
		const reservation = provider.budget.reserve(task, route, estimate, queued);
		const timeout = AbortSignal.timeout(estimate.durationMs);
		const active = AbortSignal.any([signal, timeout]);
		function settle(reported: AgentCapacity | null, success: boolean) {
			try {
				retryWindowWrite(() => reservation.settle(reported, success));
			} catch (error) {
				if (error instanceof AgentBudgetWindowUnavailable) throw error;
				retryWindowWrite(() => reservation.settle(null));
				throw new FatalError("invalid inference usage");
			}
		}
		let result: Awaited<ReturnType<AgentInferenceBudget["infer"]>>;
		try {
			active.throwIfAborted();
			const { proposal, reported } = await provider.infer(
				task,
				evidence,
				active,
			);
			result = { proposal: parseAgentProposal(proposal), reported };
		} catch (error) {
			let failure: AgentProviderFailure | null = null;
			try {
				if (error instanceof AgentProviderFailure || error instanceof Response)
					failure = reservation.failure(error);
			} catch (cause) {
				if (cause instanceof AgentBudgetWindowUnavailable) throw cause;
				settle(null, false);
				throw new FatalError("inference failed");
			}
			settle(failure?.reported ?? null, false);
			if (signal.aborted || failure?.reason === "cancelled")
				throw new FatalError("inference cancelled");
			if (timeout.aborted) throw new FatalError("inference timed out");
			if (failure?.reason === "rate")
				throw new FatalError("provider rate limited");
			if (failure?.reason === "quota")
				throw new FatalError("provider quota exhausted");
			if (failure?.reason === "outage")
				throw new FatalError("provider unavailable");
			throw new FatalError("inference failed");
		}
		settle(result.reported, !active.aborted);
		if (active.aborted)
			throw new FatalError(
				signal.aborted ? "inference cancelled" : "inference timed out",
			);
		return result.proposal;
	};
}
