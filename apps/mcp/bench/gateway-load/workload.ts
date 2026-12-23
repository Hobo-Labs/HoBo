import {
	type LoadStage,
	seededRandom,
	stageBounds,
} from "../../../../test/setup/load/stages.js";

export interface GatewayPlan {
	readonly seed: number;
	readonly peakPerSecond: number;
	readonly latencyScale: number;
	readonly faults: boolean;
	readonly evenPrincipals?: number;
	readonly stages: readonly LoadStage[];
}

export interface Caller {
	readonly tenant: string;
	readonly name: string;
	readonly share: number;
	readonly kind: "command" | "observation";
	readonly bursts?: number;
}

export interface GatewayArrival {
	readonly id: number;
	readonly at: number;
	readonly stage: number;
	readonly caller: Caller;
}

const SKEWED: readonly Caller[] = [
	{
		tenant: "busy",
		name: "monorepo",
		share: 0.45,
		kind: "command",
		bursts: 12,
	},
	{ tenant: "busy", name: "developers", share: 0.1, kind: "command" },
	{ tenant: "steady", name: "developers", share: 0.1, kind: "command" },
	{ tenant: "quiet", name: "developers", share: 0.05, kind: "command" },
	{ tenant: "steady", name: "alerts", share: 0.05, kind: "observation" },
	{ tenant: "quiet", name: "poller", share: 0.25, kind: "observation" },
];
const BURST_EVERY_MS = 10_000;
const LONGEST_FAULT_MS = 30_000;

export function callersFor(plan: GatewayPlan): readonly Caller[] {
	const count = plan.evenPrincipals;
	if (count === undefined) return SKEWED;
	return Array.from({ length: count }, (_, index) => ({
		tenant: `tenant-${index % 16}`,
		name: `agent-${index}`,
		share: 1 / count,
		kind: "command",
	}));
}

export function planCalls(plan: GatewayPlan): GatewayArrival[] {
	const random = seededRandom(plan.seed);
	const bounds = stageBounds(plan.stages);
	const arrivals: Omit<GatewayArrival, "id">[] = [];
	for (const [stage, { factor }] of plan.stages.entries()) {
		const { from = 0, until = 0 } = bounds[stage] ?? {};
		for (const caller of callersFor(plan)) {
			const meanGapMs = 1000 / (plan.peakPerSecond * factor * caller.share);
			const gap = () => -Math.log(1 - random()) * meanGapMs;
			for (let at = from + gap(); at < until; at += gap())
				arrivals.push({ at: Math.floor(at), stage, caller });
			for (let at = from; caller.bursts && at < until; at += BURST_EVERY_MS)
				for (let call = 0; call < caller.bursts * factor; call++)
					arrivals.push({ at, stage, caller });
		}
	}
	arrivals.sort((a, b) => a.at - b.at);
	return arrivals.map((arrival, id) => ({ ...arrival, id }));
}

export function faultWindows(plan: GatewayPlan) {
	const soak = plan.stages.findIndex(({ name }) => name === "soak");
	const bounds = stageBounds(plan.stages)[soak];
	if (!plan.faults || !bounds) return undefined;
	const length = bounds.until - bounds.from;
	const duration = Math.floor(Math.min(LONGEST_FAULT_MS, length / 10));
	const window = (fraction: number) => {
		const from = bounds.from + Math.floor(length * fraction);
		return { from, until: from + duration };
	};
	return { backendSlow: window(0.3), backendDown: window(0.65) };
}

export function backendLatencyMs(plan: GatewayPlan, id: number) {
	const random = seededRandom(plan.seed ^ Math.imul(id + 1, 2654435761));
	return Math.max(
		1,
		Math.ceil((80 - 120 * Math.log(1 - random())) * plan.latencyScale),
	);
}
