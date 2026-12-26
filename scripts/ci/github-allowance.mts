import type { GithubAllowance } from "#hobo/ci-core/stranded-sweep";

export const ALLOWANCE_TITLE = "hobo-ci-github-allowance";
export const THROTTLED_TITLE = "hobo-ci-recovery-throttled";

const HOUR_MS = 3_600_000;

export type Share = "required" | "recovery" | "delivery" | "monitoring";

export type Reader = Readonly<{
	workflow: string;
	share: Share;
	requestsPerRun: number;
	runsPerHour: number;
	givesWay: boolean;
}>;

export type AllowanceBudget = Readonly<{
	hourlyLimit: number;
	readers: Readonly<Record<string, Reader>>;
}>;

export const MAX_COUNTED_RUNS = 6;
const PLANNER_LIST_READS = 5;
const RUNNER_BINDING_READS = 1;

export const READERS = {
	"fabric-pull-request": {
		workflow: "hobo-ci.yml",
		share: "required",
		requestsPerRun:
			PLANNER_LIST_READS + MAX_COUNTED_RUNS + RUNNER_BINDING_READS,
		runsPerHour: 122,
		givesWay: false,
	},
	"fabric-merge-group": {
		workflow: "hobo-ci.yml",
		share: "required",
		requestsPerRun: 11,
		runsPerHour: 128,
		givesWay: false,
	},
	"fabric-push": {
		workflow: "hobo-ci.yml",
		share: "required",
		requestsPerRun: 3,
		runsPerHour: 15,
		givesWay: false,
	},
	"queue-recovery": {
		workflow: "merge-queue-reaper.yml",
		share: "recovery",
		requestsPerRun: 18,
		runsPerHour: 24,
		givesWay: false,
	},
	"stranded-sweep": {
		workflow: "merge-queue-reaper.yml",
		share: "recovery",
		requestsPerRun: 48,
		runsPerHour: 12,
		givesWay: false,
	},
	"main-red": {
		workflow: "ci-health.yml",
		share: "monitoring",
		requestsPerRun: 20,
		runsPerHour: 6,
		givesWay: false,
	},
	"dependency-monitor": {
		workflow: "ci-health.yml",
		share: "monitoring",
		requestsPerRun: 20,
		runsPerHour: 1,
		givesWay: false,
	},
	"provider-evidence": {
		workflow: "ci-health.yml",
		share: "monitoring",
		requestsPerRun: 20,
		runsPerHour: 1,
		givesWay: false,
	},
	"merge-deadline": {
		workflow: "ci-health.yml",
		share: "monitoring",
		requestsPerRun: 10,
		runsPerHour: 1,
		givesWay: false,
	},
	"lane-times": {
		workflow: "ci-health.yml",
		share: "monitoring",
		requestsPerRun: 60,
		runsPerHour: 1,
		givesWay: true,
	},
	"manual-lanes": {
		workflow: "ci-health.yml",
		share: "monitoring",
		requestsPerRun: 100,
		runsPerHour: 1,
		givesWay: true,
	},
	"pr-supersession": {
		workflow: "pr-supersession.yml",
		share: "delivery",
		requestsPerRun: 3,
		runsPerHour: 15,
		givesWay: false,
	},
	release: {
		workflow: "release-hobo.yml",
		share: "delivery",
		requestsPerRun: 100,
		runsPerHour: 1,
		givesWay: false,
	},
	"release-ts-autocode": {
		workflow: "release-ts-autocode.yml",
		share: "delivery",
		requestsPerRun: 2,
		runsPerHour: 1,
		givesWay: false,
	},
	site: {
		workflow: "cd-site.yml",
		share: "delivery",
		requestsPerRun: 20,
		runsPerHour: 1,
		givesWay: false,
	},
	"ci-deps": {
		workflow: "ci-deps-publish.yml",
		share: "delivery",
		requestsPerRun: 2,
		runsPerHour: 15,
		givesWay: false,
	},
	"actions-lock": {
		workflow: "actions-lock.yml",
		share: "delivery",
		requestsPerRun: 10,
		runsPerHour: 2,
		givesWay: false,
	},
	pricing: {
		workflow: "pricing-ci.yml",
		share: "delivery",
		requestsPerRun: 3,
		runsPerHour: 6,
		givesWay: false,
	},
	"aws-emulator": {
		workflow: "aws-emulator.yml",
		share: "delivery",
		requestsPerRun: 3,
		runsPerHour: 6,
		givesWay: false,
	},
	"cloudflare-container": {
		workflow: "cloudflare-container.yml",
		share: "delivery",
		requestsPerRun: 3,
		runsPerHour: 6,
		givesWay: false,
	},
	"cloudflare-workerd": {
		workflow: "cloudflare-workerd.yml",
		share: "delivery",
		requestsPerRun: 3,
		runsPerHour: 6,
		givesWay: false,
	},
	"native-supervisor": {
		workflow: "native-supervisor.yml",
		share: "delivery",
		requestsPerRun: 2,
		runsPerHour: 1,
		givesWay: false,
	},
	"fleet-integration": {
		workflow: "fleet-integration.yml",
		share: "delivery",
		requestsPerRun: 2,
		runsPerHour: 1,
		givesWay: false,
	},
	"stage-gate": {
		workflow: "stage-gate-s0.yml",
		share: "delivery",
		requestsPerRun: 2,
		runsPerHour: 1,
		givesWay: false,
	},
	"provider-ledger": {
		workflow: "provider-ledger.yml",
		share: "delivery",
		requestsPerRun: 600,
		runsPerHour: 2,
		givesWay: true,
	},
	"ci-health": {
		workflow: "ci-health.yml",
		share: "monitoring",
		requestsPerRun: 450,
		runsPerHour: 1,
		givesWay: true,
	},
	"merge-flow": {
		workflow: "ci-health.yml",
		share: "monitoring",
		requestsPerRun: 320,
		runsPerHour: 3,
		givesWay: true,
	},
	verification: {
		workflow: "verification.yml",
		share: "delivery",
		requestsPerRun: 3,
		runsPerHour: 3,
		givesWay: false,
	},
	"coverage-nightly": {
		workflow: "coverage-nightly.yml",
		share: "delivery",
		requestsPerRun: 30,
		runsPerHour: 1,
		givesWay: true,
	},
} as const satisfies Readonly<Record<string, Reader>>;

export type ReaderName = keyof typeof READERS;

export const BUDGET: AllowanceBudget = { hourlyLimit: 5_000, readers: READERS };

export function keptForOthers({ readers }: AllowanceBudget): number {
	return Object.values(readers)
		.filter(({ givesWay }) => !givesWay)
		.reduce(
			(sum, { requestsPerRun, runsPerHour }) =>
				sum + requestsPerRun * runsPerHour,
			0,
		);
}

export function budgetFindings(budget: AllowanceBudget): readonly string[] {
	const kept = keptForOthers(budget);
	const largestPass = Math.max(
		0,
		...Object.values(budget.readers)
			.filter(({ givesWay }) => givesWay)
			.map(({ requestsPerRun }) => requestsPerRun),
	);
	return [
		...Object.entries(budget.readers).flatMap(([name, reader]) =>
			reader.givesWay &&
			(reader.share === "required" || reader.share === "recovery")
				? [`${name}: a ${reader.share} reader must not give way`]
				: [],
		),
		...(kept + largestPass > budget.hourlyLimit
			? [
					`the readers that never give way may spend ${kept} requests an hour and the largest pass of any other reader ${largestPass}, over GitHub's limit of ${budget.hourlyLimit}`,
				]
			: []),
	];
}

export class AllowanceKept extends Error {}

export function assertMayRead(
	{ remaining, resetAtMs }: GithubAllowance,
	nowMs: number,
	budget: AllowanceBudget = BUDGET,
): void {
	const hoursLeft = Math.min(1, Math.max(0, (resetAtMs - nowMs) / HOUR_MS));
	const kept = Math.ceil(keptForOthers(budget) * hoursLeft);
	if (remaining < kept)
		throw new AllowanceKept(
			`${remaining} GitHub API requests are left until ${new Date(resetAtMs).toISOString()}, under the ${kept} kept for required checks and recovery`,
		);
}

export function allowanceNotice(
	reader: string,
	{ limit, remaining, resetAtMs }: GithubAllowance,
): string {
	return `::notice title=${ALLOWANCE_TITLE}::${JSON.stringify({ v: 1, reader, limit, remaining, resetAt: new Date(resetAtMs).toISOString() })}`;
}
