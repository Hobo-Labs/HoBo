import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

import { capVitestWorkers } from "../../../../../scripts/ci/vitest-max-workers.mts";

const LIVE_ENGINE_TESTS = "test/**/*live*.test.ts";
const liveEngineSlots = capVitestWorkers(availableParallelism()) ?? 1;

export default defineConfig({
	test: {
		setupFiles: [
			fileURLToPath(
				new URL(
					"../../../../../test/setup/install-sqlite-provider.ts",
					import.meta.url,
				),
			),
		],
		environment: "node",
		projects: [
			{
				extends: true,
				test: {
					name: "unit",
					include: ["test/**/*.test.ts"],
					exclude: [LIVE_ENGINE_TESTS],
					maxWorkers: capVitestWorkers(undefined),
					maxConcurrency: capVitestWorkers(3),
					sequence: { groupOrder: 0 },
				},
			},
			{
				extends: true,
				test: {
					name: "live",
					include: [LIVE_ENGINE_TESTS],
					maxWorkers: liveEngineSlots,
					maxConcurrency: 1,
					sequence: { groupOrder: 1 },
					provide: { rivetLiveEngineSlots: liveEngineSlots },
				},
			},
		],
	},
});
