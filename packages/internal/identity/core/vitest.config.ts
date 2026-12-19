import { defineConfig } from "vitest/config";
import { capVitestWorkers } from "../../../../vitest.config.ts";

export default defineConfig({
	test: {
		environment: "node",
		include: ["test/**/*.test.ts", "contracts/**/*.test.ts"],
		maxWorkers: capVitestWorkers(undefined),
	},
});
