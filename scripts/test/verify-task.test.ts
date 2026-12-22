import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { it } from "node:test";
import { cliShards, taskScript } from "../dev/verify-task.mts";

const manifest = { name: "sample", version: "1.0.0" };
const test = "vitest run --config ../../vitest.config.ts test/";

it("delegates custom lifecycle scripts, shell commands and extra arguments to pnpm", () => {
	const select = (scripts: Record<string, string>, ...args: string[]) =>
		taskScript(["run", "test", ...args], { ...manifest, scripts });
	assert.equal(select({ test })?.script, test);
	assert.equal(select({ test, pretest: "node custom.mts" }), undefined);
	assert.equal(select({ test, posttest: "node cleanup.mts" }), undefined);
	assert.equal(select({ test: "vitest run && node check.mts" }), undefined);
	assert.equal(select({ test }, "--", "test/a.ts"), undefined);
	assert.equal(select({ test: "vitest run 'test/*.ts'" }), undefined);
	assert.equal(
		taskScript(["run", "build"], {
			...manifest,
			scripts: { build: "tsrs -p tsconfig.json" },
		})?.task,
		"build",
	);
});

if (process.platform !== "win32" && process.execve) {
	it("runs the workspace hook before Vitest, propagates failures and restores the package manager", () => {
		const root = mkdtempSync(join(tmpdir(), "verify-task-"));
		const cwd = join(root, "pkg");
		const bin = join(cwd, "node_modules", ".bin");
		const launcher = join(import.meta.dirname, "../dev/verify-bin");
		const executable = join(launcher, "pnpm");
		try {
			mkdirSync(bin, { recursive: true });
			mkdirSync(join(root, "scripts/dev"), { recursive: true });
			writeFileSync(
				join(cwd, "package.json"),
				JSON.stringify({
					...manifest,
					scripts: {
						test: "vitest run",
						pretest:
							"node --experimental-strip-types ../scripts/dev/ensure-built.mts",
					},
				}),
			);
			writeFileSync(
				join(root, "scripts/dev/ensure-built.mts"),
				"console.log(process.env.npm_lifecycle_event);process.exitCode=Number(process.env.HOOK_EXIT);",
			);
			writeFileSync(join(root, "pnpm"), '#!/bin/sh\necho "delegated $*"\n', {
				mode: 0o755,
			});
			writeFileSync(
				join(bin, "vitest"),
				'#!/bin/sh\necho "$npm_package_name $npm_lifecycle_event $*"\npnpm --version\nexit 7\n',
				{ mode: 0o755 },
			);
			const run = (hash: string, hook: string) =>
				spawnSync(executable, ["run", "test"], {
					cwd,
					encoding: "utf8",
					env: {
						...process.env,
						TURBO_HASH: hash,
						HOOK_EXIT: hook,
						PATH: [launcher, root, process.env.PATH].join(delimiter),
					},
				});
			const delegated = run("", "0");
			assert.equal(delegated.stdout, "delegated run test\n", delegated.stderr);
			const failed = run("123", "9");
			assert.equal(failed.status, 9, failed.stderr);
			assert.equal(failed.stdout, "pretest\n");
			const direct = run("123", "0");
			assert.equal(direct.status, 7, direct.stderr);
			assert.equal(
				direct.stdout,
				"pretest\nsample test run\ndelegated --version\n",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
}

it("partitions only the full CLI run and keeps smaller hosts serial", () => {
	const cli = {
		...manifest,
		name: "@hobo/cli",
		scripts: { test: "vitest run" },
	};
	const memory = 16 * 1024 ** 3;
	assert.deepEqual(cliShards(cli, "test", 4, memory), [1, 2, 3, 4]);
	assert.deepEqual(cliShards(cli, "test", 3, memory), []);
	assert.deepEqual(cliShards(cli, "test", 4, memory - 1), []);
	assert.deepEqual(cliShards(cli, "test:unit", 4, memory), []);
	assert.deepEqual(
		cliShards({ ...cli, scripts: { test } }, "test", 4, memory),
		[],
	);
	assert.deepEqual(cliShards({ ...cli, name: "other" }, "test", 4, memory), []);
});
