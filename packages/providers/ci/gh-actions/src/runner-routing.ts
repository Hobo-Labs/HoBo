import { z } from "zod";

export const GENERIC_RUNNER_LABELS: ReadonlySet<string> = new Set([
	"self-hosted",
	"linux",
	"x64",
	"arm64",
	"windows",
	"macos",
]);

export const RunnerRoutingLabelSchema = z
	.string()
	.regex(/^[a-z0-9][a-z0-9_.-]{0,79}$/u)
	.refine((label) => !GENERIC_RUNNER_LABELS.has(label), {
		message: "a generic self-hosted label matches any runner",
	});

const whole = (min: number, max: number) => z.number().int().min(min).max(max);

const RunnerRoutingPoolSchema = z
	.object({
		labels: z.array(RunnerRoutingLabelSchema).min(1).max(16),
		runnerNamePrefix: z.string().min(1).max(128),
		maxRunners: whole(0, 10_000),
	})
	.strict();

export const RUNNER_ROUTING_PINS = [
	"auto",
	"fleet",
	"local",
	"github",
] as const;
export type RunnerRoutingPin = (typeof RUNNER_ROUTING_PINS)[number];

export const DEFAULT_RETIRED_ROUTING_VARIABLES: readonly string[] = [
	"HOBO_CI_FLEET_ROUTES",
	"HOBO_CI_FLEET_CAPACITY",
	"HOBO_CI_ROUTE",
	"HOBO_CI_LOCAL_RUNNER",
	"HOBO_CI_ROUTE_MAX_WAIT_SECONDS",
	"HOBO_CI_ROUTE_MAX_QUEUED",
	"HOBO_CI_TRUNK_RUNNER",
	"HOBO_CI_BOX_RUNNER",
	"HOBO_CI_MAIN_REUSE_MERGE_QUEUE",
];

const RunnerRoutingQueueSchema = z
	.object({
		maxWaitSeconds: whole(1, 3600).default(120),
		maxQueued: whole(1, 1000).default(32),
	})
	.strict();

const RunnerRoutingLabelsSchema = z
	.object({
		fleet: RunnerRoutingLabelSchema.default("hobo"),
		trunk: RunnerRoutingLabelSchema.default("hobo-trunk"),
		local: RunnerRoutingLabelSchema.default("hobo-local-host"),
		github: RunnerRoutingLabelSchema.default("ubuntu-24.04"),
		box: RunnerRoutingLabelSchema.default("hobo-box"),
	})
	.strict();

const RunnerRoutingMainGateSchema = z
	.object({
		reuseMergeQueue: z.boolean().default(true),
	})
	.strict();

const RunnerRoutingMergeGroupSchema = z
	.object({
		reusePrFabric: z.boolean().default(true),
	})
	.strict();

const RunnerRoutingVerdictSchema = z
	.object({
		minFreeRunners: whole(1, 9999).default(1),
		enterMs: whole(10_000, 3_600_000).default(60_000),
		exitMs: whole(10_000, 3_600_000).default(30_000),
		stallMs: whole(60_000, 3_600_000).default(600_000),
	})
	.strict();

const RunnerRoutingBoxSchema = z
	.object({
		slots: whole(1, 64).default(2),
		trunkSlots: whole(0, 63).optional(),
		trunkLend: z.union([z.literal(0), z.literal(1)]).default(0),
		prCapWithTrunk: whole(0, 64).default(1),
		mergeGroupLeases: whole(1, 64).default(1),
		capacityVolatilityMb: whole(0, 1_048_576).default(1024),
		trunkHeadroomFleetDeferMs: whole(1000, 3_600_000).default(45_000),
		jobAdmission: z.enum(["pull", "push"]).default("pull"),
	})
	.strict()
	.transform((box) => ({
		...box,
		trunkSlots: box.trunkSlots ?? (box.slots >= 2 ? 1 : 0),
	}))
	.refine((box) => box.trunkSlots < box.slots, {
		message: "trunkSlots must leave at least one shared slot",
	});

const RunnerRoutingSelfUpdateSchema = z
	.object({
		enabled: z.boolean().default(true),
		intervalHours: whole(1, 168).default(3),
	})
	.strict();

export const RunnerRoutingSchema = z
	.object({
		pin: z.enum(RUNNER_ROUTING_PINS).default("auto"),
		queue: RunnerRoutingQueueSchema.default({
			maxWaitSeconds: 120,
			maxQueued: 32,
		}),
		labels: RunnerRoutingLabelsSchema.default({
			fleet: "hobo",
			trunk: "hobo-trunk",
			local: "hobo-local-host",
			github: "ubuntu-24.04",
			box: "hobo-box",
		}),
		localRunner: z.boolean().default(false),
		boxRunner: z.boolean().default(false),
		mainWorkspaceParallelCap: whole(1, 32).default(8),
		mainGate: RunnerRoutingMainGateSchema.default({ reuseMergeQueue: true }),
		mergeGroup: RunnerRoutingMergeGroupSchema.default({ reusePrFabric: true }),
		verdict: RunnerRoutingVerdictSchema.default({
			minFreeRunners: 1,
			enterMs: 60_000,
			exitMs: 30_000,
			stallMs: 600_000,
		}),
		box: RunnerRoutingBoxSchema.default({
			slots: 2,
			trunkSlots: 1,
			trunkLend: 0,
			prCapWithTrunk: 1,
			mergeGroupLeases: 1,
			capacityVolatilityMb: 1024,
			trunkHeadroomFleetDeferMs: 45_000,
			jobAdmission: "pull",
		}),
		externalPools: z.array(RunnerRoutingPoolSchema).max(32).default([]),
		retiredVariables: z
			.array(z.string().regex(/^HOBO_CI_[A-Z0-9_]{1,60}$/u))
			.max(32)
			.default([...DEFAULT_RETIRED_ROUTING_VARIABLES]),
		selfUpdate: RunnerRoutingSelfUpdateSchema.default({
			enabled: true,
			intervalHours: 3,
		}),
	})
	.strict()
	.meta({ id: "RunnerRouting" });

export type RunnerRouting = Readonly<z.infer<typeof RunnerRoutingSchema>>;

export function parseRunnerRouting(
	value: z.infer<ReturnType<typeof z.json>> | undefined,
): RunnerRouting | undefined {
	const parsed = RunnerRoutingSchema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

export function runnerRoutingLabels(
	policy: Pick<RunnerRouting, "labels">,
): ReadonlySet<string> {
	const { fleet, trunk, local, github } = policy.labels;
	return new Set([fleet, trunk, local, github]);
}
