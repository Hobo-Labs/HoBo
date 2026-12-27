import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		globalSetup: [
			fileURLToPath(
				new URL(
					"../../../../../test/setup/hobo-test-homes.ts",
					import.meta.url,
				),
			),
		],
	},
});
