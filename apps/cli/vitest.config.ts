import { defineConfig, mergeConfig } from "vitest/config";
import rootConfig, { capVitestWorkers } from "../../vitest.config.js";
import { RELEASE_INTEGRATION_TEST_FILES } from "./test/support/release-integration-test-files.js";

export default mergeConfig(
	rootConfig,
	defineConfig({
		test: {
			isolate: false,
			fileParallelism: false,
			include: ["test/**/*.test.ts"],
			exclude: [
				"e2e/**",
				"test/live-*.test.ts",
				...RELEASE_INTEGRATION_TEST_FILES,
			],
			maxWorkers: capVitestWorkers(1),
			maxConcurrency: 2,
			setupFiles: ["./test/support/restore-process-state.ts"],
			server: {
				deps: {
					// need Vite to resolve .js specifiers in TypeScript sources.
					external: [
						/\/packages\/(?!internal\/core\/(?:commands|app-loader)\/).*\/dist\//u,
						/[/\\]node_modules[/\\]typescript[/\\]/,
					],
				},
			},
			typecheck: {
				checker: "tsrs",
				enabled: true,
				include: ["test/**/*.test-d.ts"],
				tsconfig: "./tsconfig.types.json",
			},
		},
	}),
);
