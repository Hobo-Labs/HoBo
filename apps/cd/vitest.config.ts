import { repoPath } from "@hobo/repo-root";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		isolate: false,
		setupFiles: [
			repoPath(import.meta.url, "test/setup/install-sqlite-provider.ts"),
		],
		include: ["test/**/*.test.ts"],
		exclude: [
			...configDefaults.exclude,
			"**/*.deep.test.ts",
			...(process.env.HOBO_MANUAL_VERIFICATION === "1"
				? []
				: ["test/evals/owner-ceremony-smoke.eval.test.ts"]),
		],
	},
});
