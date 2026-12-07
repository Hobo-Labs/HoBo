import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		isolate: false,
		include: ["test/**/*.test.ts", "contracts/**/*.test.ts"],
		environment: "node",
	},
});
