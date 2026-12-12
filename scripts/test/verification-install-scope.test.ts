import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

test("scopes installation to the selected site test, its codegen tools and dependencies", () => {
	const root = mkdtempSync(join(tmpdir(), "hobo-ci-install-"));
	const write = (path: string, text: string) => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	};
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
	try {
		git("init", "-q");
		git("config", "user.name", "Test Fixture");
		git("config", "user.email", "ci@example.test");
		write("package.json", '{"name":"root","private":true}\n');
		write(
			"pnpm-workspace.yaml",
			"packages:\n  - apps/*\n  - tools/*\n  - packages/core/*\n",
		);
		write("turbo.json", '{"tasks":{"test":{"dependsOn":["build"]}}}\n');
		for (const id of ["workspace-tests", "unknown-work"]) {
			write(
				`scripts/ci/lanes/${id}.json`,
				JSON.stringify({
					id,
					name: id,
					from: "test",
					events: ["merge_group"],
					timeout_minutes: 1,
				}),
			);
		}
		write(
			"apps/site/package.json",
			JSON.stringify({
				name: "@hobo/site",
				scripts: { test: "pnpm run codegen:check && vitest run" },
				dependencies: { "@hobo/core-fixture": "workspace:*" },
			}),
		);
		write(
			"packages/core/library/package.json",
			'{"name":"@hobo/core-fixture"}\n',
		);
		write("tools/schema-tools/package.json", '{"name":"@hobo/schema-tools"}\n');
		write("tools/unrelated/package.json", '{"name":"@hobo/unrelated"}\n');
		write("apps/site/src/example.ts", "export const example = 1;\n");
		git("add", ".");
		git("commit", "-qm", "base");
		const base = git("rev-parse", "HEAD");
		write("apps/site/src/example.ts", "export const example = 2;\n");
		git("add", ".");
		git("commit", "-qm", "change site");
		const module = new URL(
			"../ci/verification-install-scope.mts",
			import.meta.url,
		);
		const output = execFileSync(
			process.execPath,
			[
				"--no-warnings",
				"--input-type=module",
				"-e",
				`import { verificationInstallDirs } from ${JSON.stringify(module.href)};
				const base = ${JSON.stringify(base)};
				console.log(JSON.stringify([
					verificationInstallDirs({ planned: ["workspace-tests:0/1"] }, base, "merge_group"),
					verificationInstallDirs({ planned: ["unknown-work"] }, base, "merge_group"),
				]));`,
			],
			{ cwd: root, encoding: "utf8" },
		);
		const [scoped, unknown] = JSON.parse(output);
		assert.deepEqual(
			new Set(scoped),
			new Set([
				".",
				"./apps/site",
				"./packages/core/library",
				"./tools/schema-tools",
			]),
		);
		assert.equal(unknown, null);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
