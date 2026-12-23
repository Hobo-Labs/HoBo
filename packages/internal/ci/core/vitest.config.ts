import { repoPath } from "@hobo/repo-root";
import { defineConfig } from "vitest/config";
export default defineConfig({
	test: {
		setupFiles: [
			repoPath(import.meta.url, "test/setup/install-sqlite-provider.ts"),
		],
		environment: "node",
		isolate: false,
		globalSetup: ["test/support/postgres-global-setup.ts"],
		include: ["test/**/*.test.ts", "contracts/**/*.test.ts"],
	},
});
