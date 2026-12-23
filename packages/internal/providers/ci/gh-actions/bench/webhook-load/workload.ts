import {
	type LoadStage,
	seededRandom,
	stageBounds,
} from "../../../../../../../test/setup/load/stages.js";

export interface WebhookPlan {
	readonly seed: number;
	readonly peakPerSecond: number;
	readonly matrixPerSecond: number;
	readonly tickMs: number;
	readonly batch: number;
	readonly faults: boolean;
	readonly stages: readonly LoadStage[];
}

export const INSTALLATIONS = {
	busy: { id: 10, repositoryId: 101, repository: "busy/monorepo", share: 0.6 },
	steady: { id: 20, repositoryId: 201, repository: "steady/app", share: 0.25 },
	quiet: { id: 30, repositoryId: 301, repository: "quiet/app", share: 0.15 },
} as const;
export type InstallationName = keyof typeof INSTALLATIONS;
export const INSTALLATION_NAMES: readonly InstallationName[] = [
	"busy",
	"steady",
	"quiet",
];

export interface Delivery {
	readonly id: string;
	readonly at: number;
	readonly stage: number;
	readonly installation: InstallationName;
	readonly event: "workflow_job" | "workflow_run";
	readonly repeat: boolean;
}

const REPEAT_SHARE = 0.03;
const LONGEST_FAULT_MS = 30_000;

export function planDeliveries(plan: WebhookPlan): Delivery[] {
	const random = seededRandom(plan.seed);
	const bounds = stageBounds(plan.stages);
	const deliveries: Delivery[] = [];
	let sequence = 0;
	function add(stage: number, at: number, installation: InstallationName) {
		const delivery: Delivery = {
			id: `delivery-${sequence++}`,
			at: Math.floor(at),
			stage,
			installation,
			event: random() < 0.75 ? "workflow_job" : "workflow_run",
			repeat: false,
		};
		deliveries.push(delivery);
		if (random() < REPEAT_SHARE)
			deliveries.push({ ...delivery, at: delivery.at + 1_000, repeat: true });
	}
	for (const [stage, { name, factor }] of plan.stages.entries()) {
		const { from = 0, until = 0 } = bounds[stage] ?? {};
		for (const installation of INSTALLATION_NAMES) {
			const rate =
				plan.peakPerSecond * factor * INSTALLATIONS[installation].share;
			const gap = () => (-Math.log(1 - random()) * 1000) / rate;
			for (let at = from + gap(); at < until; at += gap())
				add(stage, at, installation);
		}
		if (name === "burst" && plan.matrixPerSecond > 0)
			for (let at = from; at < until; at += 1000 / plan.matrixPerSecond)
				add(stage, at, "busy");
	}
	return deliveries.sort((a, b) => a.at - b.at);
}

export function faultWindows(plan: WebhookPlan) {
	const soak = plan.stages.findIndex(({ name }) => name === "soak");
	const bounds = stageBounds(plan.stages)[soak];
	if (!plan.faults || !bounds) return undefined;
	const length = bounds.until - bounds.from;
	const duration = Math.floor(Math.min(LONGEST_FAULT_MS, length / 10));
	const window = (fraction: number) => {
		const from = bounds.from + Math.floor(length * fraction);
		return { from, until: from + duration };
	};
	return { providerThrottled: window(0.6), storeDown: window(0.8) };
}

export function processingMs(plan: WebhookPlan, id: string) {
	const random = seededRandom(
		plan.seed ^ Math.imul(Number(id.slice(9)) + 1, 2654435761),
	);
	return Math.ceil(30 - 50 * Math.log(1 - random()));
}
