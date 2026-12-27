import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import {
	COMPARED_GENERATORS,
	comparedGenerators,
	hasCompareMode,
	trackedGenerators,
	uncomparedGeneratorFindings,
} from "../checks/uncompared-generators.mts";
import { ciCallers } from "../checks/unreached-commands.mts";
import { readsLiveTree } from "../lib/live-tree.mts";

readsLiveTree("**/package.json", "**/*.{ts,mts}");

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

it("requires an executed generator and an exact --check argument after it", () => {
	const scripts = {
		test: "echo pnpm run verify",
		verify: `node ${PLANTED} --check`,
	};
	for (const text of [
		`echo ${scripts.verify}`,
		`printf '%s' "unused && ${scripts.verify}"`,
		`# ${scripts.verify}`,
		`node ${PLANTED} # --check`,
		`node --check ${PLANTED}`,
		`node ${PLANTED} --check-only`,
		`node other.mts ${PLANTED} --check`,
		"node apps/other/emit-planted.mts --check",
		"node scripts/dev/emit-planted.mts --label 'check && --check'",
		`node --conditions ${PLANTED} other.mts --check`,
		`node -C ${PLANTED} other.mts --check`,
		"echo pnpm run verify",
		"printf '%s' 'unused && pnpm run verify'",
		"true # && pnpm run verify",
		"pnpm run test",
	]) {
		assert.equal(
			comparedGenerators(scripts, [text]).includes(PLANTED),
			false,
			text,
		);
	}
});

it("resolves the Node entry file from the script's workspace", () => {
	const scripts = {
		test: 'echo "ready && set" && pnpm run verify',
		verify:
			'node --import ../loader.mts --conditions dev -C ci "./emit.mts" --check',
	};
	assert.deepEqual(
		comparedGenerators(scripts, ["pnpm run test"], "apps/shop"),
		["apps/shop/emit.mts"],
	);
	assert.deepEqual(
		comparedGenerators(
			{},
			[
				"pnpm --dir ../.. exec node --import=./loader.mts scripts/emit.mts --check",
			],
			"apps/shop",
		),
		["scripts/emit.mts"],
	);
});

it("keeps newlines and escaped quotes inside printed arguments", () => {
	const scripts = { verify: `node ${PLANTED} --check` };
	for (const text of [
		`printf '%s' 'first\n${scripts.verify}\nlast'`,
		'echo "first\npnpm run verify\nlast"',
		String.raw`echo "escaped \" && pnpm run verify && \""`,
		'# "comment\necho ok # && pnpm run verify',
	])
		assert.deepEqual(comparedGenerators(scripts, [text]), [], text);
	for (const text of [
		'echo "first\n# still quoted\nlast" && pnpm run verify',
		String.raw`echo "escaped \" # text" && pnpm run verify`,
		'# "comment\npnpm run verify',
		"# comment \\\npnpm run verify",
		"pnpm run \\\n  verify",
	])
		assert.deepEqual(comparedGenerators(scripts, [text]), [PLANTED], text);
});

it("follows Turbo root tasks only before the forwarding separator", () => {
	const scripts = { verify: `node ${PLANTED} --check` };
	for (const text of [
		"turbo run test -- //#verify",
		"pnpm exec turbo run test -- pnpm run verify",
		`turbo run test -- ${scripts.verify}`,
	])
		assert.deepEqual(comparedGenerators(scripts, [text]), [], text);
	for (const text of [
		"turbo run //#verify -- --flag",
		"pnpm exec turbo run test -- //#other && pnpm run verify",
	])
		assert.deepEqual(comparedGenerators(scripts, [text]), [PLANTED], text);
});
