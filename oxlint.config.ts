import { defineConfig } from "oxlint";

export default defineConfig({
	ignorePatterns: [
		".agent/**",
		".agents/**",
		".claude/**",
		".codex/**",
		".continue/**",
		".cursor/**",
		".gemini/**",
		".opencode/**",
		".pi/**",
		".roo/**",
		".windsurf/**",
		".hobo/**",
		".impeccable/**",
		".optimizexp/**",
		".serena/**",
		".tools/**",
		".worktrees/**",
		".github/skills/**",
		"barebones/**",
		"demo/**",
		"external/**",
		"tools/oxlint/anti-slop/**",
		"**/_generated/**",
		"packages/runtime/wit/src/generated/**",
		"**/dist/**",
		"**/node_modules/**",
	],
	jsPlugins: [
		{ name: "anti-slop", specifier: "./tools/oxlint/anti-slop/index.ts" },
	],
	rules: {
		"anti-slop/no-chained-type-assertions": "error",
		"anti-slop/no-conditional-empty-object-spread": "error",
		"anti-slop/no-known-value-widening": "error",
		"anti-slop/no-module-mocking": "error",
		"anti-slop/no-object-parameters": "error",
		"anti-slop/no-reflect-apply": "error",
		"anti-slop/no-reflect-get": "error",
		"anti-slop/no-runtime-typeof": "error",
		"anti-slop/no-shape-in-symbol-names": "error",
		"anti-slop/no-unknown-parameters": "error",
		"anti-slop/no-unknown-returns": "error",
		"anti-slop/no-unknown-type-aliases": "error",
		"anti-slop/no-unsafe-dictionary-type": "error",
		"anti-slop/no-widen-then-assert": "error",
		"no-restricted-imports": [
			"error",
			{
				paths: [
					{
						name: "node:sqlite",
						message:
							"Open SQLite through openSqlite from @hobo/core/sqlite; only the @hobo/data-node-sqlite plugin binds node:sqlite.",
					},
				],
			},
		],
	},
	overrides: [
		{
			files: [
				"packages/providers/data/node-sqlite/src/**",
				"**/test/**",
				"**/tests/**",
				"**/contracts/**",
				"**/*.test.ts",
				"**/*.test.mts",
				"scripts/**",
			],
			rules: {
				"no-restricted-imports": "off",
			},
		},
		{
			files: [
				"packages/*/*/src/domain/**/*.ts",
				"packages/*/*/src/host/**/*.ts",
				"packages/providers/*/*/src/domain/**/*.ts",
				"packages/providers/*/*/src/host/**/*.ts",
				"apps/*/src/domain/**/*.ts",
				"apps/*/src/host/**/*.ts",
				"packages/ci/core/src/cluster/**/*.ts",
				"packages/providers/iac/alchemy/src/**/*.ts",
			],
			jsPlugins: [
				{
					name: "anti-slop-effect",
					specifier: "./tools/oxlint/anti-slop/effect/index.ts",
				},
			],
			rules: {
				"anti-slop-effect/no-service-constructor-imports": "error",
			},
		},
	],
});
