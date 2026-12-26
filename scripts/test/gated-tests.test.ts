import assert from "node:assert/strict";
import test from "node:test";
import {
	ciTestRuns,
	type Declaration,
	gatedTestFindings,
	gatedTests,
	leftOutTestFindings,
} from "../checks/gated-tests.mts";
import type { LedgerFindings } from "../checks/ledger-findings.mts";

const PACKAGE = "packages/store";
const SUITE = `${PACKAGE}/test/live.test.ts`;
const GATED = 'it.skipIf(!process.env.STORE_URL)("reads", () => {});';
const LANE = "pnpm --filter @hobo/store exec vitest run test/live.test.ts";
const MANIFESTS = [
	{
		dir: ".",
		name: "",
		scripts: { "test:live": `STORE_URL="\${STORE_URL:-local}" ${LANE}` },
	},
	{
		dir: PACKAGE,
		name: "@hobo/store",
		scripts: {
			test: "vitest run",
			"test:unit": "vitest run test/ --exclude 'test/live*'",
			"test:runner": "node test/runner.mts",
		},
	},
];

function tree(files: Record<string, string>) {
	return {
		files: Object.keys(files),
		read: (file: string) => files[file] ?? "",
	};
}

function judge({
	callers = [],
	files = {},
	declarations = {},
}: {
	callers?: string[];
	files?: Record<string, string>;
	declarations?: Record<string, Declaration>;
}): LedgerFindings {
	const sources = tree({ [SUITE]: GATED, ...files });
	return gatedTestFindings(
		gatedTests(sources),
		ciTestRuns(callers, MANIFESTS, sources),
		declarations,
		sources.read,
	);
}

const findings = (input: Parameters<typeof judge>[0]) => judge(input).refused;

const REFUSED = [
	`${SUITE}: STORE_URL gates a test, but no CI lane both sets it and runs this file`,
];

test("refuses a gate that no lane sets", () => {
	assert.deepEqual(findings({ callers: ["pnpm run test"] }), REFUSED);
});

for (const [name, caller] of [
	[
		"sets the variable but runs another file",
		`export STORE_URL=x\n${LANE.replace("live", "other")}`,
	],
	["runs the file without the variable", LANE],
	[
		"sets the variable only for another command",
		`STORE_URL=x pnpm run build\n${LANE}`,
	],
	[
		"excludes the file",
		"export STORE_URL=x\npnpm --filter @hobo/store run test:unit",
	],
	["only mentions the command in a comment", `# STORE_URL=x ${LANE}`],
] as const)
	test(`refuses a lane that ${name}`, () => {
		assert.deepEqual(findings({ callers: [caller] }), REFUSED);
	});

for (const [name, caller] of [
	["exports it and runs the file", `export STORE_URL=x\n${LANE}`],
	["sets it for the command", `STORE_URL=x timeout 60 ${LANE}`],
	["sets it in a workflow", `    env:\n      STORE_URL: x\n    run: ${LANE}`],
	["runs a root script that sets it", "pnpm run test:live"],
	[
		"runs the whole package",
		"export STORE_URL=x\npnpm --filter=@hobo/store test",
	],
	[
		"forwards the file through turbo",
		"export STORE_URL=x\nmise exec -- pnpm exec turbo run test --filter=@hobo/store -- \\\n  test/live.test.ts",
	],
	["starts a runner that sets it", "pnpm --filter @hobo/store run test:runner"],
] as const)
	test(`accepts a lane that ${name}`, () => {
		assert.deepEqual(
			findings({
				callers: [caller],
				files: {
					[`${PACKAGE}/test/runner.mts`]:
						'spawnSync("vitest", ["test/live.test.ts"], { env: { STORE_URL: url } });',
				},
			}),
			[],
		);
	});

for (const [name, source] of [
	[
		"a ternary",
		"const live = process.env.STORE_URL ? describe : describe.skip;",
	],
	[
		"runIf",
		'const url = process.env.STORE_URL;\nit.runIf(url)("reads", () => {});',
	],
	[
		"a skip option",
		'test("reads", { skip: !process.env.STORE_URL }, () => {});',
	],
	[
		"a skip call",
		'test("reads", (t) => { if (!process.env.STORE_URL) t.skip(); });',
	],
	[
		"destructuring",
		'const { STORE_URL: url } = process.env;\nit.skipIf(!url)("reads", () => {});',
	],
	[
		"an imported helper",
		'import { live } from "./support.js";\nit.runIf(live())("reads", () => {});',
	],
	[
		"a computed name",
		'const read = (prefix) => process.env[`${prefix}_URL`];\nit.runIf(read("STORE"))("reads", () => {});',
	],
] as const)
	test(`finds a gate written as ${name}`, () => {
		assert.deepEqual(
			findings({
				files: {
					[SUITE]: source,
					[`${PACKAGE}/test/support.ts`]:
						"export function live() { return process.env.STORE_URL; }",
				},
			}),
			REFUSED,
		);
	});

test("ignores variables the runner sets and tests that never skip", () => {
	assert.deepEqual(
		findings({
			files: {
				[SUITE]: 'it.skipIf(process.env.CI)("reads", () => {});',
				[`${PACKAGE}/test/plain.test.ts`]: "read(process.env.STORE_URL);",
			},
		}),
		[],
	);
});

test("accepts a declared gate and only reports it once a lane covers it", () => {
	const declarations = {
		"STORE_*": { needs: "account", reason: "writes to the owner's store" },
	} satisfies Record<string, Declaration>;
	assert.deepEqual(findings({ declarations }), []);
	assert.deepEqual(judge({ declarations, callers: [`STORE_URL=x ${LANE}`] }), {
		refused: [],
		leftover: [
			"STORE_*: declared, but every test it gates is covered by a CI lane; remove the declaration",
		],
	});
	assert.deepEqual(
		findings({
			declarations: { STORE_URL: { needs: "account", reason: " " } },
		}),
		["STORE_URL: declared without a reason"],
	);
});

test("holds an alternative to the variable it replaces", () => {
	const files = {
		[SUITE]:
			'it.skipIf(!process.env.STORE_URL && !process.env.STORE_SOCKET)("reads", () => {});',
	};
	const declarations = {
		STORE_SOCKET: { alternativeTo: "STORE_URL", reason: "a local socket" },
	} satisfies Record<string, Declaration>;
	assert.deepEqual(
		findings({ files, declarations, callers: [`STORE_URL=x ${LANE}`] }),
		[],
	);
	assert.ok(
		findings({ files, declarations }).includes(
			`${SUITE}: STORE_SOCKET is declared an alternative to STORE_URL, which CI does not provide for this file`,
		),
	);
});

test("holds a provider to the files it lists", () => {
	const declarations = {
		STORE_URL: { providedBy: "scripts/provide.mts", reason: "starts a store" },
	} satisfies Record<string, Declaration>;
	assert.deepEqual(
		findings({
			declarations,
			files: { "scripts/provide.mts": '["test/live.test.ts"]' },
		}),
		[],
	);
	assert.deepEqual(findings({ declarations }), [
		`${SUITE}: STORE_URL is declared as provided by scripts/provide.mts, which does not mention test/live.test.ts`,
	]);
});

test("refuses a test file its package leaves out until a lane runs it", () => {
	const kept = `${PACKAGE}/test/plain.test.ts`;
	const other = `${PACKAGE}/acceptance/run.test.ts`;
	const sources = tree({ [SUITE]: GATED, [kept]: "", [other]: "" });
	const leftOut = (
		test: string,
		callers: string[] = [],
		declarations: Record<string, Declaration> = {},
	) => {
		const manifests = [
			{ dir: PACKAGE, name: "@hobo/store", scripts: { test } },
		];
		return leftOutTestFindings(
			gatedTests(sources),
			ciTestRuns(callers, manifests, sources),
			manifests,
			declarations,
			sources,
		);
	};
	const finding = (file: string) =>
		`${file}: the test script of ${PACKAGE} leaves it out`;
	const partial = "vitest run test/ --exclude 'test/live*'";
	assert.deepEqual(leftOut("vitest run"), []);
	assert.deepEqual(leftOut("node build.mts"), []);
	assert.deepEqual(leftOut(partial), [finding(SUITE), finding(other)]);
	assert.deepEqual(leftOut(partial, [LANE]), [finding(other)]);
	assert.deepEqual(
		leftOut(partial, [], {
			STORE_URL: { needs: "account", reason: "writes to the owner's store" },
		}),
		[finding(other)],
	);
	assert.deepEqual(
		leftOut(partial, [], {
			STORE_URL: { providedBy: "scripts/provide.mts", reason: "starts one" },
		}),
		[finding(SUITE), finding(other)],
	);
});
