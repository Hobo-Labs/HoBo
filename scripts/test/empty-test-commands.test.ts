import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
	emptyTestCommandFindings,
	type Tree,
	trackedEmptyTestCommandFindings,
} from "../checks/empty-test-commands.mts";
import { readsLiveTree } from "../lib/live-tree.mts";

readsLiveTree("**/package.json", "**/vitest*.config.ts", "**/cucumber.yaml");

const contents = {
	"scripts/test/a.test.ts": "",
	"packages/app/test/app.test.ts": "",
	"packages/app/contracts/consumer/app.test.ts": "",
	"packages/app/features/app.feature": "",
	"packages/app/features/cucumber.yaml":
		"default:\n  paths:\n    - features/*.feature\n",
	"packages/app/features/empty.yaml":
		"default:\n  paths:\n    - gone/*.feature\n",
	"packages/app/vitest.gone.config.ts":
		'export default { test: { include: ["gone/**/*.test.ts"] } };',
	"packages/app/vitest.open.config.ts":
		"export default { test: { passWithNoTests: true } };",
	"packages/app/vitest.strict.config.ts":
		"export default { test: { passWithNoTests: false } };",
};
const tree: Tree = {
	files: Object.keys(contents),
	read: (file) => new Map(Object.entries(contents)).get(file) ?? "",
	categoryFiles: (category) =>
		category === "scripts" ? ["scripts/test/a.test.ts"] : [],
};
const configFinding =
	"packages/app/vitest.open.config.ts: passWithNoTests turns an empty selection into a pass; remove it";

function findings(dir: "." | "packages/app", script: string): string[] {
	const planted = (at: string) => (at === dir ? { planted: script } : {});
	return emptyTestCommandFindings(
		[
			{ dir: ".", name: "", scripts: planted(".") },
			{
				dir: "packages/app",
				name: "@t/app",
				scripts: { "test:unit": "vitest run test", ...planted("packages/app") },
			},
		],
		tree,
	).filter((finding) => finding !== configFinding);
}

const EMPTY: readonly (readonly ["." | "packages/app", string])[] = [
	["packages/app", "vitest run contracts/provider"],
	["packages/app", "vitest run test --passWithNoTests"],
	["packages/app", "vitest run test --exclude '**/app.test.ts'"],
	["packages/app", "vitest run --config vitest.gone.config.ts"],
	["packages/app", "vitest run --config vitest.missing.config.ts"],
	["packages/app", "pnpm run build && CI=1 vitest run gone"],
	["packages/app", "node --test 'gone/*.test.ts'"],
	[
		"packages/app",
		"node node_modules/x/cucumber.js --config features/empty.yaml",
	],
	[".", "(cd packages/app && vitest run gone)"],
	[".", "node scripts/dev/run-tests.ts --category=dom"],
	[".", "sh scripts/dev/with-pinned-node.sh turbo run test:gone"],
	[".", "turbo run test:unit --filter=@t/gone"],
	[".", "pnpm --filter @t/gone run test:unit"],
	[".", "pnpm --filter @t/app run test:gone"],
	[".", "pnpm --filter @t/app exec vitest run gone"],
];
const SELECTING: typeof EMPTY = [
	["packages/app", "vitest run contracts/consumer"],
	["packages/app", "vitest run --config vitest.strict.config.ts"],
	["packages/app", "node --test 'test/*.test.ts'"],
	["packages/app", "node --test ./test/app.test.ts"],
	[
		"packages/app",
		"node node_modules/x/cucumber.js --config features/cucumber.yaml",
	],
	[
		".",
		"(cd packages/app && vitest run test) && node --test 'scripts/test/*.test.ts'",
	],
	[".", "node scripts/dev/run-tests.ts --category=scripts"],
	[".", "turbo run test:unit --filter './packages/**'"],
	[".", "pnpm --filter @t/app run test:unit"],
	[".", "pnpm --filter @t/app exec vitest run test"],
];

describe("declared test commands that select no test", () => {
	for (const [dir, script] of EMPTY)
		it(`refuses ${script} in ${dir}`, () => {
			assert.equal(findings(dir, script).length, 1);
		});

	it("accepts the same forms once they select a test", () => {
		for (const [dir, script] of SELECTING)
			assert.deepEqual(findings(dir, script), [], script);
	});

	it("refuses a Vitest config that passes an empty run", () => {
		assert.deepEqual(emptyTestCommandFindings([], tree), [configFinding]);
	});

	it("finds none in the tracked manifests", () => {
		assert.deepEqual(
			trackedEmptyTestCommandFindings(
				JSON.parse(readFileSync("package.json", "utf8")).scripts,
			),
			[],
		);
	});
});
