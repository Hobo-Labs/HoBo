import { defineConfig } from "vitest/config";
import { capVitestWorkers } from "../../vitest.config.ts";

export default defineConfig({
	test: {
		maxConcurrency: capVitestWorkers(2),
		maxWorkers: capVitestWorkers(2),
		setupFiles: ["./test/alchemy-home.setup.ts"],
	},
});
