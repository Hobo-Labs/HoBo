import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";

type Shard = Readonly<{ mutate: readonly string[]; break: number }>;

const base: {
	mutate: string[];
	concurrency?: number;
	thresholds: Record<string, number>;
} = JSON.parse(
	readFileSync(new URL("./stryker.cd.json", import.meta.url), "utf8"),
);

const SHARDS = new Map<string, Shard>([
	[
		"1",
		{
			mutate: [
				"packages/cd/core/src/placement/decide.ts",
				"packages/cd/core/src/verification/stats.ts",
				"packages/cd/resolver-components/src/secrets.ts",
			],
			break: 60,
		},
	],
	[
		"2",
		{
			mutate: [
				"packages/cd/core/src/fanout/schedule.ts",
				"packages/cd/core/src/fanout/classify.ts",
				"packages/cd/core/src/verification/evaluate.ts",
				"packages/cd/core/src/reconcile/transport.ts",
				"packages/cd/core/src/freight/manifest.ts",
				"packages/cd/resolver-components/src/egress.ts",
				"packages/cd/resolver-components/src/manifest.ts",
			],
			break: 50,
		},
	],
]);

const name = process.env.HOBO_MUTATION_SHARD ?? "";
const shard = SHARDS.get(name);
if (name !== "" && shard === undefined)
	throw new Error(
		`HOBO_MUTATION_SHARD must be one of ${[...SHARDS.keys()].join(", ")}`,
	);
const lane = [...new Set([...SHARDS.values()].flatMap((s) => s.mutate))];
if (lane.sort().join() !== [...base.mutate].sort().join())
	throw new Error("the cd shards must cover the lane's mutate list exactly");

export default {
	...base,
	concurrency: base.concurrency ?? availableParallelism() * 2,
	...(shard && {
		mutate: shard.mutate,
		incrementalFile: `reports/mutation/cd-${name}-incremental.json`,
		jsonReporter: { fileName: `reports/mutation/cd-${name}.json` },
		thresholds: { ...base.thresholds, break: shard.break },
	}),
};
