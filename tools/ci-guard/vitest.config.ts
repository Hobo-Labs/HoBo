import { repoPath } from "@hobo/repo-root";
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		globalSetup: [repoPath(import.meta.url, "test/setup/hobo-test-homes.ts")],
		exclude: ["dist/**", "node_modules/**"],
	},
});
