import { defineConfig } from "oxlint";
import { NOT_LINTED_GLOBS } from "./scripts/lib/lint-scope.mts";

export default defineConfig({
	ignorePatterns: [...NOT_LINTED_GLOBS],
	categories: { correctness: "off" },
	jsPlugins: [
		{ name: "anti-slop", specifier: "./tools/oxlint/anti-slop/index.ts" },
		{ name: "hobo", specifier: "./tools/oxlint/hobo/index.ts" },
		{
			name: "anti-slop-hobo",
			specifier: "./tools/oxlint/anti-slop-hobo/index.ts",
		},
	],
	rules: {
		"eslint/no-constant-binary-expression": "error",
		"eslint/no-delete-var": "error",
		"eslint/no-empty-static-block": "error",
		"eslint/no-invalid-regexp": "error",
		"eslint/no-iterator": "error",
		"eslint/no-unassigned-vars": "error",
		"eslint/no-unused-expressions": "error",
		"oxc/bad-array-method-on-arguments": "error",
		"oxc/bad-char-at-comparison": "error",
		"oxc/bad-comparison-sequence": "error",
		"oxc/bad-match-all-arg": "error",
		"oxc/bad-min-max-func": "error",
		"oxc/bad-object-literal-comparison": "error",
		"oxc/bad-replace-all-arg": "error",
		"oxc/const-comparisons": "error",
		"oxc/double-comparisons": "error",
		"oxc/erasing-op": "error",
		"oxc/missing-throw": "error",
		"oxc/number-arg-out-of-range": "error",
		"oxc/only-used-in-recursion": "error",
		"oxc/uninvoked-array-callback": "error",
		"typescript/no-unnecessary-parameter-property-assignment": "error",
		"typescript/prefer-as-const": "error",
		"unicorn/no-empty-file": "error",
		"unicorn/no-new-array": "error",
		"unicorn/no-unnecessary-await": "error",
		"unicorn/prefer-string-starts-ends-with": "error",
		"anti-slop/no-argv-option-injection": "error",
		"anti-slop/no-chained-type-assertions": "error",
		"anti-slop/no-conditional-empty-object-spread": "error",
		"anti-slop/no-direct-token-verify": "error",
		"anti-slop/no-known-value-widening": "error",
		"anti-slop/no-module-mocking": "error",
		"anti-slop/no-object-parameters": "error",
		"anti-slop/no-partial-order-comparison": "error",
		"anti-slop/no-reflect-apply": "error",
		"anti-slop/no-reflect-get": "error",
		"anti-slop/no-runtime-typeof": "error",
		"anti-slop/no-secret-argv": "error",
		"anti-slop/no-shape-in-symbol-names": "error",
		"anti-slop/no-unchecked-archive-join": "error",
		"anti-slop/no-unknown-parameters": "error",
		"anti-slop/no-unknown-returns": "error",
		"anti-slop/no-unknown-type-aliases": "error",
		"anti-slop/no-unsafe-dictionary-type": "error",
		"anti-slop/no-untrusted-record-member-access": "error",
		"anti-slop/no-variable-time-secret-comparison": "error",
		"anti-slop/no-widen-then-assert": "error",
		"hobo/no-input-default-coercion": "error",
		"hobo/no-unchecked-map-entries": "error",
		"anti-slop-hobo/no-interactive-package-manager-spawn": "error",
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
			files: ["packages/internal/fleet/core/src/keys/token-verifier.ts"],
			rules: {
				"anti-slop/no-direct-token-verify": "off",
			},
		},
		{
			files: [
				"**/test/**",
				"**/tests/**",
				"**/contracts/**",
				"**/fixtures/**",
				"**/__tests__/**",
				"**/*.test.ts",
				"**/*.test.mts",
				"**/*.test.tsx",
				"packages/internal/economics/routing/model/**",
			],
			rules: {
				"hobo/no-input-default-coercion": "off",
				"hobo/no-unchecked-map-entries": "off",
			},
		},
		{
			files: [
				"packages/internal/providers/data/node-sqlite/src/**",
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
			files: ["packages/**", "apps/**", "scripts/**"],
			jsPlugins: [
				{
					name: "anti-slop-hobo",
					specifier: "./tools/oxlint/anti-slop-hobo/index.ts",
				},
			],
			rules: {
				"anti-slop-hobo/require-loopback-guard": "error",
			},
		},
		{
			files: [
				"**/test/**",
				"**/tests/**",
				"**/contracts/**",
				"**/e2e/**",
				"**/model/**",
				"**/*.test.ts",
				"**/*.test.mts",
			],
			rules: {
				"anti-slop-hobo/require-loopback-guard": "off",
			},
		},
		{
			files: [
				"**/test/**",
				"**/tests/**",
				"**/*.test.ts",
				"**/*.test.mts",
				"**/*.test-d.ts",
				"**/*.type-tests.ts",
			],
			rules: {
				"anti-slop/no-argv-option-injection": "off",
				"anti-slop/no-secret-argv": "off",
			},
		},
		{
			files: [
				"packages/internal/*/*/src/domain/**/*.ts",
				"packages/internal/*/*/src/host/**/*.ts",
				"packages/internal/providers/*/*/src/domain/**/*.ts",
				"packages/internal/providers/*/*/src/host/**/*.ts",
				"apps/**/src/domain/**/*.ts",
				"apps/**/src/host/**/*.ts",
				"packages/internal/ci/core/src/cluster/**/*.ts",
				"packages/internal/providers/iac/alchemy/src/**/*.ts",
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
		{
			files: [
				"packages/**/src/**",
				"apps/**/src/**",
				"apps/*/{config,core,platform,cli,pwa,mcp,acp}/**/*.ts",
			],
			jsPlugins: [
				{
					name: "anti-slop-codegen",
					specifier: "./tools/oxlint/anti-slop/codegen/index.ts",
				},
			],
			rules: {
				"anti-slop-codegen/no-unsafe-source-interpolation": "error",
			},
		},
		{
			files: [
				"packages/**/src/**",
				"apps/**/src/**",
				"apps/*/{config,core,platform,cli,pwa,mcp,acp}/**/*.ts",
				"tools/*/src/**",
			],
			jsPlugins: [
				{
					name: "anti-slop-hobo",
					specifier: "./tools/oxlint/anti-slop-hobo/index.ts",
				},
			],
			rules: {
				"anti-slop-hobo/no-fail-open-decision": "error",
				"anti-slop-hobo/no-handle-cleared-before-revoke": "error",
				"anti-slop-hobo/no-not-found-as-revoked": "error",
				"anti-slop-hobo/no-raw-mcp-handshake-name": "error",
				"anti-slop-hobo/no-recency-correlated-result": "error",
				"anti-slop-hobo/no-unbounded-module-cache": "error",
				"anti-slop-hobo/no-unguarded-freshness": "error",
				"anti-slop-hobo/no-unstripped-header-forward": "error",
			},
		},
		{
			files: ["apps/cli/src/**"],
			rules: {
				"anti-slop-hobo/no-direct-deployment-record-read": "error",
			},
		},
		{
			files: [
				"apps/cli/src/deployment-records-adapter.ts",
				"apps/cli/src/local-deployment.ts",
				"apps/cli/src/embedded-execution-yard.ts",
				"apps/cli/src/import-command.ts",
				"apps/cli/src/claim-command.ts",
				"apps/cli/src/erase-command.ts",
			],
			rules: {
				"anti-slop-hobo/no-direct-deployment-record-read": "off",
			},
		},
		{
			files: ["packages/internal/providers/*/*/test/**"],
			jsPlugins: [
				{
					name: "anti-slop-hobo",
					specifier: "./tools/oxlint/anti-slop-hobo/index.ts",
				},
			],
			rules: {
				"anti-slop-hobo/no-handmade-provider-fake": "error",
			},
		},
		{
			files: ["**"],
			jsPlugins: [
				{
					name: "anti-slop-hobo",
					specifier: "./tools/oxlint/anti-slop-hobo/index.ts",
				},
			],
			rules: {
				"anti-slop-hobo/no-real-time-race-in-test": "error",
				"anti-slop-hobo/no-tagged-digest-image": "error",
				"anti-slop-hobo/require-process-group-guard": "error",
			},
		},
		{
			files: ["**"],
			jsPlugins: [
				{
					name: "anti-slop-hobo",
					specifier: "./tools/oxlint/anti-slop-hobo/index.ts",
				},
			],
			rules: {
				"anti-slop-hobo/no-ambient-ai-provider-key": "error",
				"anti-slop-hobo/no-environment-credential": "error",
			},
		},
		{
			files: [
				"**/test/**",
				"**/tests/**",
				"**/e2e/**",
				"**/features/**",
				"**/acceptance/**",
				"**/contracts/**",
				"**/fixtures/**",
				"**/*.test.*",
				"**/*.spec.*",
			],
			jsPlugins: [
				{
					name: "anti-slop-hobo",
					specifier: "./tools/oxlint/anti-slop-hobo/index.ts",
				},
			],
			rules: {
				"anti-slop-hobo/no-compile-into-dist-in-test": "error",
				"anti-slop-hobo/require-isolated-git-fixture": "error",
			},
		},
		{
			files: ["scripts/test/fixtures/anti-slop-hobo/**"],
			rules: {
				"anti-slop-hobo/no-compile-into-dist-in-test": "off",
			},
		},
		{
			files: ["scripts/test/fixtures/no-argv-option-injection/**"],
			rules: {
				"anti-slop-hobo/require-isolated-git-fixture": "off",
			},
		},
		{
			files: [
				"examples/ci-runner-balancing/src/bin/host-runner.ts",
				"examples/ci-runner-balancing/src/bin/rebalance.ts",
				"packages/internal/providers/secrets/opensesame/test/fixtures/fake-opensesame.mts",
				"packages/internal/providers/secrets/opensesame/test/real/child-fetch.mts",
			],
			rules: {
				"anti-slop-hobo/no-environment-credential": "off",
			},
		},
		{
			files: ["apps/mcp/src/handshake.ts"],
			rules: {
				"anti-slop-hobo/no-raw-mcp-handshake-name": "off",
			},
		},
		{
			files: [
				"packages/internal/providers/**/test/**/*.test.*",
				"packages/internal/providers/**/test/**/support/**",
			],
			jsPlugins: [
				{
					name: "anti-slop-hobo",
					specifier: "./tools/oxlint/anti-slop-hobo/index.ts",
				},
			],
			rules: {
				"anti-slop-hobo/no-provider-double-without-pact": "error",
			},
		},
		{
			files: [
				"packages/**",
				"apps/**",
				"tools/**",
				"scripts/**",
				"test/**",
				"examples/**",
			],
			jsPlugins: [
				{
					name: "anti-slop-hobo",
					specifier: "./tools/oxlint/anti-slop-hobo/index.ts",
				},
			],
			rules: {
				"anti-slop-hobo/no-lifo-global-restore": "error",
			},
		},
		{
			files: [
				"**/*.test.ts",
				"**/*.test.mts",
				"**/*.test.tsx",
				"**/*.spec.ts",
				"scripts/test/fixtures/anti-slop-hobo/**",
			],
			rules: {
				"anti-slop-hobo/no-lifo-global-restore": "off",
			},
		},
	],
});
