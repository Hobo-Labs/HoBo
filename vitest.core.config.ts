import { defineConfig, mergeConfig } from "vitest/config";
import { vitestWorkerLimit } from "./scripts/ci/vitest-max-workers.mts";
import rootConfig from "./vitest.config.ts";

const config = mergeConfig(
	rootConfig,
	defineConfig({
		test: {
			...vitestWorkerLimit(process.env.CI ? 1 : undefined),
			isolate: false,
			server: { deps: { external: [/[/\\]node_modules[/\\]typescript[/\\]/] } },
		},
	}),
);

config.test = {
	...config.test,
	globalSetup: [config.test?.globalSetup ?? []]
		.flat()
		.filter((setup) => !setup.endsWith("wasmtime-global-setup.ts")),
};

export default config;
