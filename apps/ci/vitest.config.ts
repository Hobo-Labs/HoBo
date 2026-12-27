import { repoPath } from "@hobo/repo-root";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		globalSetup: [repoPath(import.meta.url, "test/setup/hobo-test-homes.ts")],
		setupFiles: [
			repoPath(import.meta.url, "test/setup/install-sqlite-provider.ts"),
		],
		isolate: false,
		include: ["test/**/*.test.ts"],
		exclude: [...configDefaults.exclude, "**/*.deep.test.ts"],
	},
});
