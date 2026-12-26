import { repoPath } from "@hobo/repo-root";
import { defineConfig } from "vitest/config";
import { builtWorkspaceModule } from "../../../../../vitest.config.ts";

export default defineConfig({
	test: {
		server: { deps: { external: [builtWorkspaceModule] } },
		isolate: false,
		setupFiles: [
			repoPath(import.meta.url, "test/setup/install-sqlite-provider.ts"),
		],
		environment: "node",
		include: ["test/**/*.test.ts", "contracts/**/*.test.ts"],
	},
});
