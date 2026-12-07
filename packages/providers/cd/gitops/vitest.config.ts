import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		isolate: false,
		environment: "node",
		include: ["test/**/*.test.ts", "contracts/**/*.test.ts"],
		server: {
			deps: {
				inline: [/@alchemy\.run\//, /\/alchemy\//],
			},
		},
	},
});
