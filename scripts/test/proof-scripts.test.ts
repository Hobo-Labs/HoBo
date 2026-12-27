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
	"**/package.json",
	"packages/**/{model,proof}/**",
	"packages/**/contracts/pacts/*.{json,mts}",
	"packages/internal/economics/{calculator,backend-routing}/data-models/*.cue",
	"packages/internal/economics/calculator/src/_generated/cue/data_models/types.ts",
	"packages/internal/core/sdk/src/grant-window.ts",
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

	it("runs a proof driver once without separately running its solver inputs", () => {
		const helper = `${OWNER}/proof/claim.mts`;
		const driver = `${OWNER}/proof/check.mts`;
		const tree = withFiles({
			[driver]:
				'const proof = join(import.meta.dirname, "claim.mts"); await checkProofs([{ proof }]);',
			[helper]: "export default async function proof() {}",
		});
		assert.deepEqual(
			packageProofs(tree).filter((path) => path.startsWith(OWNER)),
			[driver],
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

	it("selects all proofs when the runner or its preload changes", () => {
		const tree = withFiles({ [PROOF]: "", [SUITE]: "" });
		for (const input of [
			"scripts/checks/proof-scripts.mts",
			"scripts/lib/ts-loader.mts",
			"test/setup/install-sqlite-provider.ts",
		]) {
			const selected = proofSelection([input], tree);
			assert.equal(selected.skills, "all", input);
			assert.ok(selected.scripts.includes(PROOF), input);
			assert.ok(selected.scripts.includes(SUITE), input);
		}
	});

	const list = (...args: readonly string[]) =>
		spawnSync(
			process.execPath,
			[
				fileURLToPath(new URL("../checks/proof-scripts.mts", import.meta.url)),
				"--list",
				...args,
			],
			{ encoding: "utf8" },
		);

	it("rejects invalid shards and worker counts before selecting scripts", () => {
		for (const option of [
			"--shard=0.5/6",
			"--shard=0/2.5",
			"--shard=0/2/3",
			"--shard=/3",
			"--shard=2/2",
			"--shard=0/0",
			"--jobs=0",
			"--jobs=1.5",
			"--jobs=9007199254740992",
		]) {
			const result = list(option);
			assert.notEqual(result.status, 0, option);
			assert.match(result.stderr, /use --shard=INDEX\/COUNT and --jobs=COUNT/u);
		}
	});

	it("splits every script over the shards once and refuses a name it does not know", () => {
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
