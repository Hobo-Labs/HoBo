import { fileURLToPath } from "node:url";
import { mergeConfig } from "vitest/config";
import root, { capVitestWorkers } from "../../../../../vitest.config.ts";

export default mergeConfig(root, {
	test: {
		maxWorkers: capVitestWorkers(1),
		globalSetup: [
			fileURLToPath(new URL("./test/alchemy-home.setup.ts", import.meta.url)),
		],
		server: { deps: { inline: [/@alchemy\.run\//, /\/alchemy\//] } },
	},
});
