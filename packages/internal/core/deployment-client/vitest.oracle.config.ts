import { createRequire } from "node:module";
import { repoPath } from "@hobo/repo-root";
import { defineConfig, mergeConfig } from "vitest/config";
import core from "../../../../scripts/ci/vitest-core.js";

const fromContracts = createRequire(
	repoPath(import.meta.url, "packages/internal/core/policy/package.json"),
);
const fromCli = createRequire(import.meta.url);

export default mergeConfig(
	core,
	defineConfig({
		resolve: {
			alias: [
				{
					find: /^@hobo\/policy$/,
					replacement: fromContracts.resolve("@hobo/policy"),
				},

				{
					find: /^@hobo\/bindles$/,
					replacement: fromCli.resolve("@hobo/bindles"),
				},
				{
					find: /^@hobo\/control-plane$/,
					replacement: fromCli.resolve("@hobo/control-plane"),
				},
				{
					find: /^@hobo\/economics-broker$/,
					replacement: fromCli.resolve("@hobo/economics-broker"),
				},
				{ find: /^@hobo\/core$/, replacement: fromCli.resolve("@hobo/core") },
			],
		},
		test: { include: ["test/**/*.oracle.test.ts"] },
	}),
);
