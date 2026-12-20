import { fileURLToPath } from "node:url";
import { repoPath } from "@hobo/repo-root";
import { mergeConfig } from "vitest/config";
import root, { capVitestWorkers } from "../../../../../vitest.config.ts";

export default mergeConfig(root, {
	test: {
		setupFiles: [
			fileURLToPath(new URL("./test/alchemy-home.setup.ts", import.meta.url)),
			repoPath(import.meta.url, "test/setup/install-sqlite-provider.ts"),
		],
		maxWorkers: capVitestWorkers(3),
		maxConcurrency: capVitestWorkers(2),
		server: { deps: { inline: [/@alchemy\.run\//, /\/alchemy\//] } },
	},
});
