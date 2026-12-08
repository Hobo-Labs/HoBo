import { defineConfig, mergeConfig } from "vitest/config";
import { capVitestWorkers } from "../../scripts/ci/vitest-max-workers.mts";
import rootConfig from "../../vitest.config.js";
import {
	DEVELOPMENT_CEREMONY_TEST_FILES,
	RELEASE_CANDIDATE_TEST_FILES,
} from "./test/support/release-integration-test-files.js";

export default mergeConfig(
	rootConfig,
	defineConfig({
		test: {
			pool: "forks",
			fileParallelism: true,
			maxWorkers: capVitestWorkers(undefined),
			server: {
				deps: {
					external: [
						/\/packages\/(?!core\/commands\/).*\/dist\//u,
						/[/\\]node_modules[/\\]typescript[/\\]/,
					],
				},
			},
			projects: Object.entries({
				"release-candidate": RELEASE_CANDIDATE_TEST_FILES,
				"development-ceremony": DEVELOPMENT_CEREMONY_TEST_FILES,
			}).map(([name, files]) => ({
				extends: true,
				test: {
					name,
					isolate: true,
					include: [...files],
				},
			})),
		},
	}),
);
