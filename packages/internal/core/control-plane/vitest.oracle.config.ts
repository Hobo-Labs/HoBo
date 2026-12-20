import { createRequire } from "node:module";
import { repoPath } from "@hobo/repo-root";
import { defineConfig } from "vitest/config";

const fromContracts = createRequire(
	repoPath(import.meta.url, "packages/internal/core/policy/package.json"),
);
const fromCloud = createRequire(import.meta.url);

export default defineConfig({
	resolve: {
		alias: [
			{
				find: /^@hobo\/policy$/,
				replacement: fromContracts.resolve("@hobo/policy"),
			},
			{ find: /^@hobo\/core$/, replacement: fromCloud.resolve("@hobo/core") },
		],
	},
	test: { include: ["test/**/*.oracle.test.ts"] },
});
