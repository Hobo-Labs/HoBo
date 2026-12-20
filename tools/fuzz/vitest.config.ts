import { repoPath } from "@hobo/repo-root";
import base from "../../vitest.config.ts";

const config: typeof base = {
	...base,
	test: {
		...base.test,
		globalSetup: [repoPath(import.meta.url, "test/setup/hobo-test-homes.ts")],
	},
};

export default config;
