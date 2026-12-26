import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { it } from "node:test";
import { cliShards, runPhases, taskScript } from "../dev/verify-task.mts";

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

it("isolates workspace builds before parallel CLI readers and keeps smaller hosts serial", async () => {
	const cli = {
		...manifest,
		name: "@hobo/cli",
		scripts: { test: "vitest run" },
	};
	const memory = 16 * 1024 ** 3;
	const phases = cliShards(cli, "test", 4, memory);
	for (const [buildStatus, readerStatus] of [
		[0, 0],
		[7, 0],
		[0, 9],
	] as const) {
		const events: string[] = [];
		const code = await runPhases(phases, async (shards) => {
			events.push(shards.join(" "));
			await Promise.resolve();
			events.push("done");
			return shards.includes("1/5") ? buildStatus : readerStatus;
		});
		assert.equal(code, buildStatus || readerStatus);
		assert.deepEqual(
			events,
			buildStatus === 0
				? ["1/5", "done", "2/5 3/5 4/5 5/5", "done"]
				: ["1/5", "done"],
		);
	}
	assert.deepEqual(cliShards(cli, "test", 3, memory), []);
	assert.deepEqual(cliShards(cli, "test", 4, memory - 1), []);
	assert.deepEqual(cliShards(cli, "test:unit", 4, memory), []);
	assert.deepEqual(
		cliShards({ ...cli, scripts: { test } }, "test", 4, memory),
		[],
	);
	assert.deepEqual(cliShards({ ...cli, name: "other" }, "test", 4, memory), []);
});

if (process.platform !== "win32") {
	it("does not start reader shards after a cancelled writer exits cleanly", () => {
		const root = mkdtempSync(join(tmpdir(), "verify-interrupt-"));
		try {
			const tool = join(root, "writer");
			writeFileSync(
				tool,
				`#!${process.execPath}
process.on("SIGTERM", () => process.exit(0));
setTimeout(() => process.exit(8), 5000);
process.kill(process.ppid, "SIGTERM");
`,
				{ mode: 0o755 },
			);
			const result = spawnSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`
				import { runPhases, runShards } from ${JSON.stringify(new URL("../dev/verify-task.mts", import.meta.url).href)};
				process.exitCode = await runPhases([["1/5"], ["2/5"]], async (shards) =>
					shards.includes("1/5") ? runShards(${JSON.stringify(tool)}, shards) : 9
				);
			`,
				],
				{ encoding: "utf8", timeout: 10_000 },
			);
			assert.equal(result.status, 1, result.stderr);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
}
