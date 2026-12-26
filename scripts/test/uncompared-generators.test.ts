import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import {
	COMPARED_GENERATORS,
	hasCompareMode,
	trackedGenerators,
	uncomparedGeneratorFindings,
} from "../checks/uncompared-generators.mts";
import { ciCallers } from "../checks/unreached-commands.mts";

const rootScripts: Record<string, string> = JSON.parse(
	readFileSync("package.json", "utf8"),
).scripts;
const generators = trackedGenerators(
	rootScripts,
	ciCallers({ unattended: true }),
);
const PLANTED = "scripts/dev/emit-planted.mts";
const planted = { ...generators, files: [...generators.files, PLANTED] };

it("refuses a generator whose output nothing compares", () => {
	assert.deepEqual(
		uncomparedGeneratorFindings(planted, COMPARED_GENERATORS).refused,
		[`${PLANTED}: no change or schedule runs its --check mode`],
	);
	const absent = "test/absent.test.ts";
	assert.deepEqual(
		uncomparedGeneratorFindings(planted, {
			...COMPARED_GENERATORS,
			[PLANTED]: { test: absent },
			"scripts/dev/gone.mts": { writesNothingTracked: "moved" },
		}),
		{
			refused: [`${PLANTED}: no change or schedule runs ${absent}`],
			leftover: ["scripts/dev/gone.mts: listed, but it needs no entry"],
		},
	);
});

it("accepts a generator whose --check mode a package test script starts", () => {
	const relay = "apps/relay/scripts/generate-offers.mts";
	assert.ok(generators.files.includes(relay));
	assert.deepEqual(
		uncomparedGeneratorFindings({ ...generators, files: [relay] }, {}).refused,
		[],
	);
});

it("reads a generator as a script that writes and has a compare mode", () => {
	assert.equal(hasCompareMode('argv.includes("--check"); writeFile(a)'), true);
	assert.equal(hasCompareMode("writeFileSync(a, b)"), false);
	assert.equal(hasCompareMode('argv.includes("--check")'), false);
});
