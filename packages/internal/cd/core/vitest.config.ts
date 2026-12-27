import { repoPath } from "@hobo/repo-root";
import { defineConfig } from "vitest/config";
import { capVitestWorkers } from "../../../../vitest.config.ts";
export default defineConfig({
	test: {
		globalSetup: [repoPath(import.meta.url, "test/setup/hobo-test-homes.ts")],
		isolate: false,
		setupFiles: [
			repoPath(import.meta.url, "test/setup/install-sqlite-provider.ts"),
		],
		environment: "node",
		include: ["test/**/*.test.ts", "contracts/**/*.test.ts"],
		maxWorkers: capVitestWorkers(undefined),
	},
});
