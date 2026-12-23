import type { LoadClock } from "../../../../../../test/setup/load/clock.js";
import type { FaultWindow } from "../../../../../../test/setup/load/stages.js";
import type { AgentTask } from "../../src/_generated/cue/data_models/types.js";
import type { AgentInferenceBudget } from "../../src/agent-budget.js";
import { agentTaskDigest } from "../../src/agent-task.js";
import {
	type Arrival,
	type LoadPlan,
	MICROS_PER_TOKEN,
	providerSample,
	TENANTS,
	type TenantName,
	TIMEOUT_MS,
	TOKEN_ESTIMATE,
} from "./workload.js";

export function createSimulatedProvider(
	plan: LoadPlan,
	clock: LoadClock,
	throttled: FaultWindow | undefined,
	arrivalOf: (task: Readonly<AgentTask>) => Arrival,
) {
	const attempts = new Map<string, number>();
	const elapsedMs = new Map<string, number>();
	const tokens = {
		busy: 0,
		steady: 0,
		quiet: 0,
		capped: 0,
	} satisfies Record<TenantName, number>;
	const totals = { calls: 0, throttled: 0 };
	function spent(id: string, ms: number) {
		elapsedMs.set(id, (elapsedMs.get(id) ?? 0) + ms);
	}
	const infer: AgentInferenceBudget["infer"] = async (
		task,
		evidence,
		signal,
	) => {
		const arrival = arrivalOf(task);
		const attempt = (attempts.get(arrival.id) ?? 0) + 1;
		attempts.set(arrival.id, attempt);
		totals.calls++;
		const now = clock.now();
		if (
			throttled &&
			TENANTS[arrival.tenant].provider === "primary" &&
			now >= throttled.from &&
			now < throttled.until
		) {
			totals.throttled++;
			throw new Response(null, {
				status: 429,
				headers: {
					"Retry-After": String(Math.ceil((throttled.until - now) / 1000)),
				},
			});
		}
		const sample = providerSample(plan, arrival, attempt);
		const stalled = sample.latencyMs >= TIMEOUT_MS;
		tokens[arrival.tenant] += stalled ? TOKEN_ESTIMATE : sample.tokens;
		spent(arrival.id, Math.min(sample.latencyMs, TIMEOUT_MS));
		await new Promise<void>((resolve, reject) => {
			signal.addEventListener("abort", () => reject(new Error("aborted")), {
				once: true,
			});
			if (!stalled) clock.after(sample.latencyMs, resolve);
		});
		return {
			proposal: {
				taskDigest: agentTaskDigest(task),
				action: "report",
				target: task.target,
				revision: task.revision,
				policy: task.policy,
				evidenceDigest: evidence.digest,
				expiresAt: task.deadline,
				intentDigest: evidence.digest,
				reversal: "withdraw",
			},
			reported: {
				attempts: 1,
				tokens: sample.tokens,
				contextBytes: 0,
				toolCalls: 0,
				durationMs: Math.min(sample.latencyMs, TIMEOUT_MS),
				spendMicros: sample.tokens * MICROS_PER_TOKEN,
				concurrent: 0,
			},
		};
	};
	return {
		infer,
		tokens,
		totals,
		elapsedMs: (id: string) => elapsedMs.get(id) ?? 0,
		called: (id: string) => attempts.has(id),
	};
}
