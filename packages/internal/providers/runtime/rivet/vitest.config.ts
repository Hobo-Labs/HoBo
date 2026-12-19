import { repoPath } from "@hobo/repo-root";
import { defineConfig } from "vitest/config";

import { capVitestWorkers } from "../../../../../scripts/ci/vitest-max-workers.mts";

export default defineConfig({
	test: {
		maxWorkers: capVitestWorkers(undefined),
		maxConcurrency: capVitestWorkers(3),
		setupFiles: [
			repoPath(import.meta.url, "test/setup/install-sqlite-provider.ts"),
		],
		environment: "node",
		include: ["test/**/*.test.ts"],
	},
});
