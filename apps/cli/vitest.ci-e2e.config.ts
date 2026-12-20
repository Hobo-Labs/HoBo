import { defineConfig } from "vitest/config";
import { capVitestWorkers } from "../../vitest.config.ts";

export default defineConfig({
	test: {
		include: ["e2e/ci.test.ts"],
		testTimeout: 30000,
		hookTimeout: 60000,
		fileParallelism: false,
		maxWorkers: capVitestWorkers(1),
	},
});
