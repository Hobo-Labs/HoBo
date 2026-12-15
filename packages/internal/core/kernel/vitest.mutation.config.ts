import { fileURLToPath } from "node:url";
import { mergeConfig } from "vitest/config";
import base from "../../../../vitest.config.ts";

export default mergeConfig(base, {
	test: {
		env: {
			HOBO_MUTATION_RESOLVER_SOURCE: fileURLToPath(
				new URL("./src/ports/resource-resolver.ts", import.meta.url),
			),
		},
	},
});
