import { createRequire } from "node:module";
import { repoPath } from "@hobo/repo-root";
import { defineConfig } from "vitest/config";

const fromContracts = createRequire(
	repoPath(import.meta.url, "packages/internal/core/policy/package.json"),
);
const fromCi = createRequire(import.meta.url);

export default defineConfig({
	resolve: {
		alias: [
			{
				find: /^@hobo\/policy$/,
				replacement: fromContracts.resolve("@hobo/policy"),
			},
			{ find: /^@hobo\/core$/, replacement: fromCi.resolve("@hobo/core") },
			{
				find: /^@hobo\/economics-pricing$/,
				replacement: fromCi.resolve("@hobo/economics-pricing"),
			},
		],
	},
	test: {
		environment: "node",
		setupFiles: [
			repoPath(import.meta.url, "test/setup/install-sqlite-provider.ts"),
		],
		include: ["test/**/*.oracle.test.ts"],
	},
});
