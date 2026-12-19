import { repoPath } from "@hobo/repo-root";
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		setupFiles: [
			repoPath(import.meta.url, "test/setup/install-sqlite-provider.ts"),
		],
		include: ["test/**/*.test.ts", "contracts/**/*.test.ts"],
		globalSetup: ["test/support/global-setup.ts"],
		testTimeout: 60_000,
		hookTimeout: 120_000,
	},
});
