import { defineConfig, mergeConfig } from "vitest/config";
import rootConfig from "../../../../vitest.config.ts";

export default mergeConfig(
	rootConfig,
	defineConfig({
		test: {
			dir: import.meta.dirname,
			include: ["limits.fixture.ts"],
		},
	}),
);
