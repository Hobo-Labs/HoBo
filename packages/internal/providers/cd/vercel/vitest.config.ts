import { pathToFileURL } from "node:url";
import { repoPath } from "@hobo/repo-root";
import { defineConfig } from "vitest/config";
import { capVitestWorkers } from "../../../../../vitest.config.ts";

export default defineConfig({
	test: {
		isolate: false,
		fileParallelism: false,
		maxWorkers: capVitestWorkers(1),
		experimental: { viteModuleRunner: false },
		execArgv: [
			`--import=${pathToFileURL(repoPath(import.meta.url, "scripts/lib/ts-loader.mts")).href}`,
		],
		maxConcurrency: 2,
		setupFiles: [
			repoPath(import.meta.url, "test/setup/install-sqlite-provider.ts"),
		],
		environment: "node",
		include: ["test/**/*.test.ts", "contracts/**/*.test.ts"],
	},
});
