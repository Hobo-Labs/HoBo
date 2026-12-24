import type {
	CheckoutEvidence,
	EvidenceDecision,
	EvidenceRequest,
	EvidenceRun,
	Host,
	Stage,
} from "../../src/_generated/cue/checkout_evidence/types.js";

const usd = 1_000_000;
const startedAt = "2026-12-24T10:00:00.000Z";

const decision = (
	atMs: number,
	capUsd: number,
	creditUsd: number,
	choice: Pick<EvidenceDecision, "selected" | "reason" | "outcome">,
): EvidenceDecision => ({
	atMs,
	capMicros: capUsd * usd,
	offers: [
		{
			host: "AWS",
			estimateMicros: 8 * usd,
			creditMicros: creditUsd * usd,
			netMicros: (8 - creditUsd) * usd,
		},
		{
			host: "Cloudflare",
			estimateMicros: 3 * usd,
			creditMicros: 0,
			netMicros: 3 * usd,
		},
	],
	...choice,
});
const credited = decision(20, 5, 8, {
	selected: "AWS",
	reason: "credits-preferred",
	outcome: "noop",
});
const shifted = (outcome: EvidenceDecision["outcome"]) =>
	decision(30, 5, 0, {
		selected: "Cloudflare",
		reason: "lowest-cost-within-budget",
		outcome,
	});
const served = (
	atMs: number,
	stage: Stage,
	host: Host,
	ms: number,
): EvidenceRequest => ({ atMs, stage, status: 200, ms, host });
const healthy = (atMs: number, stage: Stage, host: Host) => ({
	atMs,
	stage,
	host,
	ready: true,
	stableUrlServed: true,
	healthy: true,
});
const approval: EvidenceRun["approval"] = {
	engine: "staging-policy",
	effect: "allow",
	action: "routing.plan",
	spendAllowanceMicros: null,
};

const evidence: CheckoutEvidence = {
	execution: "local",
	pricing: "synthetic",
	billedMicros: null,
	revision: "0".repeat(40),
	checkoutRevision: "checkout-1",
	nodeVersion: "24.22.2",
	probeIntervalMs: 50,
	minSavingsToSwitchMicros: usd,
	budget: {
		startedAt,
		approval,
		decisions: [
			credited,
			shifted("reapplied"),
			decision(400, 2, 0, {
				selected: null,
				reason: "budget-exhausted",
				outcome: "denied",
			}),
		],
		routes: [
			{ atMs: 40, cloudflarePercent: 10 },
			{ atMs: 140, cloudflarePercent: 50 },
			{ atMs: 240, cloudflarePercent: 100 },
		],
		health: [
			healthy(130, "ramp-10", "Cloudflare"),
			healthy(230, "ramp-50", "Cloudflare"),
			healthy(330, "ramp-100", "Cloudflare"),
		],
		requests: [
			served(10, "baseline", "AWS", 9),
			served(100, "ramp-10", "AWS", 2),
			served(200, "ramp-50", "Cloudflare", 4),
			served(300, "ramp-100", "Cloudflare", 3),
		],
		refusals: [
			{ atMs: 390, capMicros: 2 * usd, reason: "budget-exhausted" },
			{ atMs: 440, capMicros: 2 * usd, reason: "budget-exhausted" },
		],
		totals: {
			requests: 4,
			aws: 2,
			cloudflare: 2,
			failed: 0,
			refused: 2,
			latencyMs: { p50: 3, p95: 9, max: 9 },
		},
	},
	recovery: {
		fault: { atMs: 220, kind: "canary-process-stopped", recoveryMs: 60 },
		run: {
			startedAt,
			approval,
			decisions: [credited, shifted("rolled-back")],
			routes: [
				{ atMs: 40, cloudflarePercent: 10 },
				{ atMs: 140, cloudflarePercent: 50 },
				{ atMs: 275, cloudflarePercent: 0 },
			],
			health: [
				healthy(130, "ramp-10", "Cloudflare"),
				{
					...healthy(270, "ramp-50", "Cloudflare"),
					ready: false,
					stableUrlServed: false,
					healthy: false,
				},
				{ ...healthy(280, "transition", "AWS"), stableUrlServed: null },
			],
			requests: [
				served(10, "baseline", "AWS", 3),
				served(100, "ramp-10", "AWS", 2),
				served(200, "ramp-50", "Cloudflare", 2),
				{ atMs: 250, stage: "ramp-50", status: 502, ms: 4, host: null },
				served(300, "restored", "AWS", 1),
			],
			refusals: [],
			totals: {
				requests: 5,
				aws: 3,
				cloudflare: 1,
				failed: 1,
				refused: 0,
				latencyMs: { p50: 2, p95: 4, max: 4 },
			},
		},
	},
};

export const checkoutEvidence = () => structuredClone(evidence);
