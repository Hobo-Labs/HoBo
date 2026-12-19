import { repoPath } from "@hobo/repo-root";
import { mergeConfig } from "vitest/config";
import root from "../../../../../vitest.config.ts";

export default mergeConfig(root, {
	test: {
		setupFiles: [
			repoPath(import.meta.url, "test/setup/install-sqlite-provider.ts"),
		],
		exclude: ["**/*.deep.test.ts"],
	},
});
