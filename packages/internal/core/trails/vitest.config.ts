import { repoPath } from "@hobo/repo-root";
import { defineConfig } from "vitest/config";
import {
	builtWorkspaceModule,
	capVitestWorkers,
} from "../../../../vitest.config.ts";

export default defineConfig({
	test: {
		server: { deps: { external: [builtWorkspaceModule] } },
		isolate: false,
		setupFiles: [
			repoPath(import.meta.url, "test/setup/install-sqlite-provider.ts"),
		],
		include: ["test/**/*.test.ts"],
		maxWorkers: capVitestWorkers(undefined),
	},
});
