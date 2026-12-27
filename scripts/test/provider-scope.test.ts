import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { type Lane, loadLanes, providerAnswers } from "../ci/ci-lanes.mts";
import { type Repo, readRepo } from "../ci/dependent-tests.mts";
import { changedImporters } from "../ci/locked-dependencies.mts";
import {
	providerScope,
	providerSuite,
	readProviderSuite,
} from "../ci/provider-scope.mts";
import { readsLiveTree } from "../lib/live-tree.mts";

readsLiveTree("**/package.json");

const pricing = "packages/pricing";
const helper = "packages/helper";
const site = "packages/site";
const files = {
	"package.json": "{}",
	[`${pricing}/package.json`]: JSON.stringify({
		name: "@hobo/pricing",
		scripts: { test: "vitest run", live: "node test/live.mts" },
	}),
	[`${pricing}/src/index.ts`]: "export {};",
	[`${pricing}/test/live.mts`]: 'import "../../../tools/live.ts";',
	[`${pricing}/test/price.test.ts`]: 'import "../src/index.ts";',
	[`${helper}/package.json`]: JSON.stringify({ name: "@hobo/helper" }),
	[`${helper}/src/index.ts`]: "export {};",
	[`${site}/package.json`]: JSON.stringify({ name: "@hobo/site" }),
	[`${site}/src/index.ts`]: "export {};",
	"test/live.test.ts": `import "../${helper}/src/index.ts";`,
	"tools/live.ts": "export {};",
};
const contents = new Map(Object.entries(files));
const repo: Repo = {
	files: new Set(Object.keys(files)),
	read: (path) => contents.get(path),
	workspaces: [
		{ dir: pricing, name: "@hobo/pricing", dependencies: [] },
		{ dir: helper, name: "@hobo/helper", dependencies: [] },
		{ dir: site, name: "@hobo/site", dependencies: [] },
	],
	laneGlobs: ["packages/*"],
};
const suite = `turbo run test --filter=@hobo/pricing
pnpm --filter @hobo/pricing run live
vitest run test/live.test.ts`;

function lock(versions: Record<string, string>): string {
	return `lockfileVersion: '9.0'

importers:

${Object.keys(versions)
	.map(
		(dir) =>
			`  ${dir}:\n    dependencies:\n      ${dir.split("/")[1]}-dep:\n        specifier: ^1.0.0\n        version: 1.0.0`,
	)
	.join("\n\n")}

packages:

  leaf@1.0.0:
    resolution: {integrity: one}

  leaf@2.0.0:
    resolution: {integrity: two}

snapshots:

${Object.entries(versions)
	.map(
		([dir, version]) =>
			`  ${dir.split("/")[1]}-dep@1.0.0:\n    dependencies:\n      leaf: ${version}\n      local: link:tools/local`,
	)
	.join("\n\n")}

  leaf@1.0.0: {}

  leaf@2.0.0: {}
`;
}

const lanes = loadLanes();
const providerLane = (id = "pricing-gate"): Lane => {
	const lane = lanes.find((entry) => entry.id === id);
	assert.ok(lane);
	return lane;
};
const locks = { base: "", head: "" };
function needed(
	changed: string[],
	{ base, head } = locks,
	readSuite = () => suite,
) {
	return providerScope(
		changed,
		repo,
		(path, side) =>
			path === "pnpm-lock.yaml" ? (side === "base" ? base : head) : undefined,
		readSuite,
	)(providerLane(), changed).needed;
}

it("plans a provider lane only for changes its suites, entries or locked dependencies reach", () => {
	const before = lock({ [pricing]: "1.0.0", [site]: "1.0.0" });
	const siteBump = {
		base: before,
		head: lock({ [pricing]: "1.0.0", [site]: "2.0.0" }),
	};
	const pricingBump = {
		base: before,
		head: lock({ [pricing]: "2.0.0", [site]: "1.0.0" }),
	};
	assert.equal(needed([`${site}/src/index.ts`]), false);
	assert.equal(
		needed([`${site}/package.json`, "pnpm-lock.yaml"], siteBump),
		false,
	);
	for (const path of [
		`${pricing}/src/index.ts`,
		`${helper}/src/index.ts`,
		"tools/live.ts",
	])
		assert.equal(needed([path]), true, path);
	assert.equal(
		needed([`${site}/package.json`, "pnpm-lock.yaml"], pricingBump),
		true,
	);
});

it("plans the lane when its scope cannot be established and trusts only an explicit skip", () => {
	const change = [`${site}/package.json`];
	assert.equal(needed([...change, "pnpm-lock.yaml"]), true);
	assert.equal(
		needed(change, locks, () => "--filter=@hobo/missing"),
		true,
	);
	assert.equal(
		needed(change, locks, () => "vitest run test/missing.test.ts"),
		true,
	);
	for (const [script, needed] of [
		["process.exit(1)", true],
		["console.log('{')", true],
		["console.log('{}')", true],
		[
			`console.log('{"pricing-gate":{"needed":false,"reason":"unreached"}}')`,
			false,
		],
	] as const) {
		const file = join(mkdtempSync(join(tmpdir(), "hobo-scope-")), "scope.mjs");
		writeFileSync(file, script);
		assert.equal(
			providerAnswers("f".repeat(40), file)(providerLane()).needed,
			needed,
			script,
		);
	}
});

it("treats changed lockfile settings as a change to every importer", () => {
	const base = lock({ [pricing]: "1.0.0" });
	assert.deepEqual(changedImporters(base, base), new Set());
	assert.deepEqual(
		changedImporters(base, `settings:\n  autoInstallPeers: true\n${base}`),
		new Set([pricing]),
	);
});

it("reads the suites of every real provider lane", () => {
	const real = readRepo();
	for (const [id, dir, entry] of [
		[
			"aws-emulator",
			"packages/internal/providers/cloud/aws-yard",
			"packages/internal/providers/cloud/aws-yard/test/run-official-aws-emulator.mts",
		],
		[
			"cloudflare-container",
			"packages/internal/providers/cloud/cloudflare-yard",
			undefined,
		],
		[
			"cloudflare-workerd",
			"packages/internal/providers/cloud/cloudflare-yard",
			"test/iac-alchemy-cloudflare-catalog.test.ts",
		],
		[
			"pricing-gate",
			"packages/internal/economics/pricing",
			"test/iac-alchemy-integration.test.ts",
		],
	] as const) {
		const { entries, workspaces } = providerSuite(
			readProviderSuite("scripts/ci/lanes", providerLane(id)),
			real,
		);
		assert.ok(workspaces.has(dir), id);
		if (entry) assert.ok(entries.includes(entry), id);
	}
});
