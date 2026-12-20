export const REPO_SCAN_VITEST_TESTS = ["test/fixture-paths-at-root.test.ts"];

export const REPO_SCAN_NODE_TESTS = [
	"scripts/test/lint-scope.test.ts",
	"test/run-tests-node-test-exclusion.test.ts",
];

export const REPO_SCAN_TESTS: readonly string[] = [
	...REPO_SCAN_VITEST_TESTS,
	...REPO_SCAN_NODE_TESTS,
];
