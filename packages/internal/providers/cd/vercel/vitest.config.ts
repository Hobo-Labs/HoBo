import { repoPath } from "@hobo/repo-root";
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		isolate: false,
		maxConcurrency: 2,
		setupFiles: [
			repoPath(import.meta.url, "test/setup/install-sqlite-provider.ts"),
		],
		environment: "node",
		include: ["test/**/*.test.ts", "contracts/**/*.test.ts"],
	},
});
