import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
	checkedProjects,
	newUncheckedFindings,
	trackedTooling,
	UNCHECKED_TOOLING,
	uncheckedToolingFindings,
} from "../checks/unchecked-tooling.mts";
import { ciCallers } from "../checks/unreached-commands.mts";
import { readsLiveTree } from "../lib/live-tree.mts";
import { gitLsFiles } from "../lib/unit-test-selection.ts";
import { readWorkspaceInventory } from "../lib/workspace-packages.mts";

readsLiveTree(
	"**/package.json",
	"packages/engine/**",
	"tools/*/tsconfig*.json",
);

const rootScripts: Record<string, string> = JSON.parse(
	readFileSync("package.json", "utf8"),
).scripts;
const callers = ciCallers({ unattended: true });
const tooling = trackedTooling(rootScripts, callers);
const PLANTED = "tools/planted/test/planted.test.ts";

describe("tooling that nothing type-checks or tests", () => {
	it("accepts the repository, and refuses a file no project or lane reaches", () => {
		assert.deepEqual(uncheckedToolingFindings(tooling, UNCHECKED_TOOLING), {
			refused: [],
			leftover: [],
		});
		const planted = { ...tooling, files: [...tooling.files, PLANTED] };
		assert.deepEqual(
			uncheckedToolingFindings(planted, UNCHECKED_TOOLING).refused,
			[
				`${PLANTED}: no project that CI type-checks includes it`,
				`${PLANTED}: nothing runs it unless a person starts it`,
			],
		);
		assert.deepEqual(
			uncheckedToolingFindings(planted, {
				...UNCHECKED_TOOLING,
				"tools/planted/**": " ",
				"tools/gone/**": "moved",
			}),
			{
				refused: ["tools/planted/**: excepted without a reason"],
				leftover: ["tools/gone/**: excepted, but nothing there is unchecked"],
			},
		);
	});

	it("counts a suite only while a change or a schedule starts it", () => {
		const harness =
			".agents/skills/optimizexp/harness/test/write-containment.test.mts";
		assert.ok(tooling.files.includes(harness));
		assert.equal(tooling.run(harness), true);
		const withoutNightly = callers.filter(
			(caller) => !caller.includes("optimizexp/harness/test"),
		);
		assert.equal(withoutNightly.length, callers.length - 1);
		const unscheduled = trackedTooling(rootScripts, withoutNightly);
		assert.equal(unscheduled.run(harness), false);
	});

	it("refuses a new package test or model file its typecheck leaves out", () => {
		const dir = "packages/engine";
		const added = gitLsFiles(["--", dir]);
		const checked = added.filter((file) =>
			/\/model\/.*\.mts$|\.test\.ts$/u.test(file),
		);
		assert.ok(checked.some((file) => file.startsWith(`${dir}/model/`)));
		assert.ok(checked.some((file) => file.endsWith(".test.ts")));
		assert.deepEqual(newUncheckedFindings(added, readWorkspaceInventory()), []);
		for (const typecheck of ["tsrs --noEmit -p tsconfig.json", "tsrs --noEmit"])
			assert.deepEqual(
				newUncheckedFindings(added, [{ dir, scripts: { typecheck } }]),
				checked.map(
					(file) =>
						`${file}: the typecheck script of ${dir} does not include it`,
				),
			);
	});

	it("reads every project a type-check script names", () => {
		assert.deepEqual(
			checkedProjects(
				"tsrs --noEmit -p tsconfig.json && tsrs --project tsconfig.test.json",
			),
			["tsconfig.json", "tsconfig.test.json"],
		);
	});
});
