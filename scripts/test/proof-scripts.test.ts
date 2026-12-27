import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	mutationSuites,
	NOT_PROOFS,
	packageProofs,
	proofSelection,
} from "../checks/proof-scripts.mts";
import {
	DRIVERS,
	diskSkillTree,
	type SkillTree,
} from "../ci/state-machine-scope.mts";
import { readsLiveTree } from "../lib/live-tree.mts";

readsLiveTree(
	"packages/**/model/*.mts",
	"packages/**/proof/*.mts",
	".agents/skills/verify-*/**",
);

const OWNER = "packages/internal/kind/owner";
const OTHER = "packages/internal/kind/other";
const BASE = "packages/internal/kind/base";
const PROOF = `${OWNER}/model/check-new.mts`;
const SUITE = ".agents/skills/verify-a/mutations/full.mts";

function withFiles(files: Readonly<Record<string, string>>): SkillTree {
	const disk = diskSkillTree();
	const workspaces = [
		...disk.workspaces,
		{ dir: OWNER, name: "@hobo/kind-owner", dependencies: ["@hobo/kind-base"] },
		{ dir: OTHER, name: "@hobo/kind-other", dependencies: [] },
		{ dir: BASE, name: "@hobo/kind-base", dependencies: [] },
	];
	return {
		workspaces,
		read: (path) => files[path] ?? disk.read(path),
		isFile: (path) => path in files || disk.isFile(path),
		isDir: (path) =>
			workspaces.some(({ dir }) => dir === path) || disk.isDir(path),
		list: (dir) => [
			...disk.list(dir),
			...Object.keys(files).filter((path) => path.startsWith(`${dir}/`)),
		],
	};
}

describe("the proof scripts no other job runs", () => {
	it("finds a new package proof by itself and leaves a module it imports to it", () => {
		const helper = `${OWNER}/model/helper.mts`;
		const tree = withFiles({
			[PROOF]: 'import { law } from "./helper.mts";\nlaw();',
			[helper]: "export const law = () => {};",
		});
		assert.deepEqual(
			packageProofs(tree).filter((path) => path.startsWith(OWNER)),
			[PROOF],
		);
		assert.deepEqual(
			packageProofs(
				withFiles({
					[PROOF]: 'import { law } from "./helper.mts";\nlaw();',
					[helper]:
						"export const law = () => {};\nif (import.meta.main) law();",
				}),
			).filter((path) => path.startsWith(OWNER)),
			[PROOF, helper],
		);
	});

	it("leaves the models the pricing lane lists to that lane", () => {
		const listed = "packages/internal/kind/owner/model/check-listed.mts";
		const lane = "scripts/ci/lanes/pricing-models.sh";
		const source = diskSkillTree().read(lane) ?? "";
		const tree = withFiles({
			[PROOF]: "",
			[listed]: "",
			[lane]: `${source}\n${listed}\n`,
		});
		assert.deepEqual(
			packageProofs(tree).filter((path) => path.startsWith(OWNER)),
			[PROOF],
		);
	});

	it("excludes only scripts that exist, each with a reason", () => {
		const tree = diskSkillTree();
		for (const [path, reason] of NOT_PROOFS) {
			assert.ok(tree.isFile(path), path);
			assert.notEqual(reason, "", path);
		}
	});

	it("selects a proof for its package and what that depends on, and for nothing else", () => {
		const tree = withFiles({ [PROOF]: "" });
		const selected = (path: string) =>
			proofSelection([path], tree).scripts.includes(PROOF);
		assert.equal(selected(`${OWNER}/src/index.ts`), true);
		assert.equal(selected(`${BASE}/src/index.ts`), true);
		assert.equal(selected(`${OTHER}/src/index.ts`), false);
		assert.equal(selected("docs/index.md"), false);
	});

	it("selects a mutation suite with its skill and every script for a shared input", () => {
		const tree = withFiles({
			".agents/skills/verify-a/VERIFY.md": `\`${OWNER}/src/index.ts\``,
			[SUITE]: "",
		});
		assert.ok(
			proofSelection([`${OWNER}/src/index.ts`], tree).scripts.includes(SUITE),
		);
		assert.ok(
			!proofSelection([`${OTHER}/src/index.ts`], tree).scripts.includes(SUITE),
		);
		assert.deepEqual(proofSelection([DRIVERS[0] ?? ""], tree).scripts, [
			...mutationSuites(tree),
			...packageProofs(tree),
		]);
	});

	it("splits every script over the shards once and refuses a name it does not know", () => {
		const list = (...args: readonly string[]) =>
			spawnSync(
				process.execPath,
				[
					fileURLToPath(
						new URL("../checks/proof-scripts.mts", import.meta.url),
					),
					"--list",
					...args,
				],
				{ encoding: "utf8" },
			);
		const lines = (...args: readonly string[]) =>
			list(...args)
				.stdout.trim()
				.split("\n");
		assert.deepEqual(
			[0, 1, 2].flatMap((index) => lines(`--shard=${index}/3`)).sort(),
			lines().sort(),
		);
		assert.match(list("packages/engine/model/gone.mts").stderr, /not a proof/u);
	});
});
