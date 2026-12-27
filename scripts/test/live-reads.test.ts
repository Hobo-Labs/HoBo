import "../../test/setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { loggedReads, readFailures, readLogIn } from "../ci/live-reads.mts";
import { reachedScriptsTests } from "../ci/scripts-test-selection.mts";
import { nodeTestArguments } from "../lib/node-test-arguments.ts";

const scratch: string[] = [];
after(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function checkout(files: Readonly<Record<string, string>>): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "hobo-live-reads-")));
	scratch.push(root);
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	}
	return root;
}

describe("the package files a scripts test reads", () => {
	const declaring = (globs: string) => `readsLiveTree(${globs});\n`;
	const manifests = declaring('"**/package.json"');
	const sample = "scripts/test/sample.test.ts";
	const loaded = "packages/a/src/loaded.ts";
	const files = {
		"packages/a/package.json": '{ "name": "@hobo/a" }\n',
		"packages/a/vitest.config.ts": "export default {};\n",
		[loaded]: "export const loaded = 1;\n",
	};
	const repoWith = (test: string) => {
		const sources = new Map(Object.entries({ ...files, [sample]: test }));
		return {
			files: new Set(sources.keys()),
			read: (path: string) => sources.get(path),
			workspaces: [{ dir: "packages/a", name: "@hobo/a", dependencies: [] }],
		};
	};
	const logOf = (lines: string) => {
		const root = checkout({ "reads.log": lines });
		return readLogIn(root, root);
	};

	it("are recorded from the test and the programs it starts, without the modules it loads", () => {
		const root = checkout({
			...files,
			[sample]: [
				'import { execFileSync } from "node:child_process";',
				'import { readFileSync } from "node:fs";',
				'import { test } from "node:test";',
				`import "../../${loaded}";`,
				'test("reads", () => {',
				'	readFileSync("packages/a/package.json", "utf8");',
				'	const program = \'require("node:fs").readFileSync("packages/a/vitest.config.ts")\';',
				'	execFileSync(process.execPath, ["-e", program]);',
				"});",
				"",
			].join("\n"),
		});
		const log = readLogIn(root, root);
		const run = spawnSync(process.execPath, nodeTestArguments([sample], 1), {
			cwd: root,
			encoding: "utf8",
			env: { ...process.env, NODE_TEST_CONTEXT: undefined, ...log.env },
		});
		assert.equal(run.status, 0, run.stdout + run.stderr);
		assert.deepEqual([...(loggedReads(log.file).get(sample) ?? [])].sort(), [
			"packages/a/package.json",
			"packages/a/vitest.config.ts",
			sample,
		]);
	});

	it("fail the run unless a change to them selects the test", () => {
		const log = logOf(
			`${sample}\tpackages/a/package.json\n${sample}\tpackages/a/vitest.config.ts\n`,
		);
		const narrow = repoWith(manifests);
		assert.deepEqual(reachedScriptsTests(["packages/a/package.json"], narrow), [
			sample,
		]);
		const [failure, ...others] = readFailures(log, [sample], narrow);
		assert.deepEqual(others, []);
		assert.match(
			failure ?? "",
			/sample\.test\.ts reads 1 package file\(s\)[^\n]*\n {2}packages\/a\/vitest\.config\.ts\n/u,
		);
		const declared = repoWith(
			declaring('"**/package.json", "**/vitest.config.ts"'),
		);
		assert.deepEqual(readFailures(log, [sample], declared), []);
	});

	it("count every file below a directory the test copies", () => {
		const log = logOf(`${sample}\tpackages/a/src\n`);
		assert.match(
			readFailures(log, [sample], repoWith(manifests)).join("\n"),
			/packages\/a\/src\/loaded\.ts/u,
		);
	});

	it("fail the run when nothing recorded a test", () => {
		assert.match(
			readFailures(logOf(""), [sample], repoWith(manifests)).join("\n"),
			/sample\.test\.ts: nothing recorded what it reads/u,
		);
	});
});
