import { repoPath } from "@hobo/repo-root";
import { defineConfig } from "vitest/config";
import { capVitestWorkers } from "../../../../scripts/ci/vitest-max-workers.mts";

export default defineConfig({
	test: {
		isolate: false,
		setupFiles: [
			repoPath(import.meta.url, "test/setup/install-sqlite-provider.ts"),
		],
		include: ["test/**/*.test.ts"],
		maxWorkers: capVitestWorkers(undefined),
	},
});
