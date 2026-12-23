export type StageName = "peak" | "burst" | "soak" | "recovery";

export interface LoadStage {
	readonly name: StageName;
	readonly seconds: number;
	readonly factor: number;
}

export interface LoadPlan {
	readonly seed: number;
	readonly peakPerSecond: number;
	readonly stages: readonly LoadStage[];
	readonly slots: number;
	readonly latencyScale: number;
	readonly faults: boolean;
}

export interface FaultWindow {
	readonly from: number;
	readonly until: number;
}

export interface Arrival {
	readonly id: string;
	readonly at: number;
	readonly stage: number;
	readonly tenant: TenantName;
	readonly owner: string;
	readonly urgent: boolean;
}

export const TIMEOUT_MS = 10_000;
export const TOKEN_ESTIMATE = 2_000;
export const MICROS_PER_TOKEN = 3;
export const UNLIMITED = 4_294_967_295;

export const TENANTS = {
	busy: { share: 0.6, provider: "primary", workers: 0.75, budgetShare: 4 },
	steady: { share: 0.2, provider: "primary", workers: 0.5, budgetShare: 4 },
	quiet: { share: 0.1, provider: "secondary", workers: 0.25, budgetShare: 4 },
	capped: { share: 0.1, provider: "primary", workers: 0.25, budgetShare: 0.4 },
} as const;
export type TenantName = keyof typeof TENANTS;
export const TENANT_NAMES: readonly TenantName[] = [
	"busy",
	"steady",
	"quiet",
	"capped",
];

const BURST_EVERY_MS = 10_000;
const BURST_PULL_REQUESTS = 12;
const BURST_SHARE = 0.15;
const ALERT_SHARE = 0.05;
const MEAN_TOKENS = 1_000;
const LONGEST_FAULT_MS = 30_000;

export function seededRandom(seed: number) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let mixed = Math.imul(state ^ (state >>> 15), state | 1);
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
	};
}

function pickTenant(draw: number): TenantName {
	let edge = 0;
	for (const tenant of TENANT_NAMES) {
		edge += TENANTS[tenant].share;
		if (draw < edge) return tenant;
	}
	return "busy";
}

export function stageBounds(plan: LoadPlan) {
	let from = 0;
	return plan.stages.map((stage) => {
		const until = from + Math.round(stage.seconds * 1000);
		const bounds = { from, until };
		from = until;
		return bounds;
	});
}

export function planArrivals(plan: LoadPlan): Arrival[] {
	const random = seededRandom(plan.seed);
	const bounds = stageBounds(plan);
	const arrivals: Omit<Arrival, "id">[] = [];
	for (const [stage, { factor }] of plan.stages.entries()) {
		const { from = 0, until = 0 } = bounds[stage] ?? {};
		const rate = plan.peakPerSecond * factor;
		const pullRequests = Math.round(
			Math.min(
				BURST_PULL_REQUESTS * factor,
				(rate * BURST_SHARE * BURST_EVERY_MS) / 1000,
			),
		);
		const alertEveryMs = 1000 / (rate * ALERT_SHARE);
		const meanGapMs =
			1000 /
			(rate * (1 - ALERT_SHARE) - (pullRequests * 1000) / BURST_EVERY_MS);
		const gap = () => -Math.log(1 - random()) * meanGapMs;
		for (let at = from + gap(); at < until; at += gap()) {
			const tenant = pickTenant(random());
			const owner =
				tenant === "busy" && random() < 0.8 ? "monorepo" : "developers";
			arrivals.push({
				at: Math.floor(at),
				stage,
				tenant,
				owner,
				urgent: false,
			});
		}
		for (let at = from; at < until; at += BURST_EVERY_MS)
			for (let pull = 0; pull < pullRequests; pull++)
				arrivals.push({
					at,
					stage,
					tenant: "busy",
					owner: "monorepo",
					urgent: false,
				});
		for (let at = from; at < until; at += alertEveryMs)
			arrivals.push({
				at: Math.floor(at),
				stage,
				tenant: "steady",
				owner: "alerts",
				urgent: true,
			});
	}
	arrivals.sort((a, b) => a.at - b.at);
	return arrivals.map((arrival, index) => ({ ...arrival, id: `job-${index}` }));
}

export function providerSample(
	plan: LoadPlan,
	arrival: Arrival,
	attempt: number,
) {
	const random = seededRandom(
		plan.seed ^
			Math.imul(Number(arrival.id.slice(4)) + 1, 2654435761) ^
			attempt,
	);
	const stalled = random() < 0.005;
	const latencyMs = stalled
		? TIMEOUT_MS * 2
		: Math.ceil((400 - 300 * Math.log(1 - random())) * plan.latencyScale);
	return {
		latencyMs: Math.max(1, latencyMs),
		tokens: Math.round(MEAN_TOKENS * (0.4 + 1.2 * random())),
	};
}

export function tokenCeiling(plan: LoadPlan, tenant: TenantName) {
	if (!plan.faults) return UNLIMITED;
	const { share, budgetShare } = TENANTS[tenant];
	const jobs = plan.stages.reduce(
		(sum, { seconds, factor }) => sum + seconds * factor * plan.peakPerSecond,
		0,
	);
	return Math.ceil(jobs * share * budgetShare * MEAN_TOKENS) + TOKEN_ESTIMATE;
}

export function faultWindows(plan: LoadPlan) {
	const soak = plan.stages.findIndex(({ name }) => name === "soak");
	const bounds = stageBounds(plan)[soak];
	if (!plan.faults || !bounds) return undefined;
	const length = bounds.until - bounds.from;
	const duration = Math.min(LONGEST_FAULT_MS, length / 10);
	function window(fraction: number): FaultWindow {
		const from = Math.floor(bounds?.from ?? 0) + Math.floor(length * fraction);
		return { from, until: from + Math.floor(duration) };
	}
	return {
		providerThrottled: window(0.15),
		storeSlow: window(0.4),
		storeDown: window(0.65),
	};
}
