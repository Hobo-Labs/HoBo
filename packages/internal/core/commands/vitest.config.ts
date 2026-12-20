import { fileURLToPath } from "node:url";
import { mergeConfig } from "vitest/config";
import core from "../../../../vitest.core.config.ts";
export default mergeConfig(core, {
	test: {
		globalSetup: [
			fileURLToPath(new URL("./test/support/run-scratch.ts", import.meta.url)),
		],
	},
});
