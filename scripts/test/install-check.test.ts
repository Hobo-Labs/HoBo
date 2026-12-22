import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { installDigest } from "../dev/install-check.mts";
import { commandForPlatform } from "../lib/env.ts";

const script = fileURLToPath(
	new URL("../dev/install-check.mts", import.meta.url),
);

it("reuses only a complete frozen workspace and runs prepare on hits", () => {
	const root = mkdtempSync(join(tmpdir(), "hobo-install-check-"));
	const env = {
		...process.env,
		npm_config_offline: "true",
		HOBO_INSTALL_CACHE_DIR: join(root, "receipt"),
	};
	const stamp = join(env.HOBO_INSTALL_CACHE_DIR, "frozen.sha256");
	const file = (name: string) => join(root, name);
	const write = (name: string, text: string) => writeFileSync(file(name), text);
	const check = (success = true) => {
		const result = spawnSync(process.execPath, [script], {
			cwd: root,
			env,
			encoding: "utf8",
		});
		assert.equal(result.status === 0, success, result.stdout + result.stderr);
		assert.equal(existsSync(stamp), success);
	};
	try {
		mkdirSync(file("packages/lib"), { recursive: true });
		write("pnpm-workspace.yaml", 'packages:\n  - "packages/*"\n');
		const manifest = JSON.stringify({
			name: "fixture",
			private: true,
			dependencies: { lib: "workspace:*" },
			scripts: { prepare: "node prepare.cjs" },
		});
		write("package.json", manifest);
		write("prepare.cjs", 'require("node:fs").appendFileSync("count","x")');
		write(
			"packages/lib/package.json",
			JSON.stringify({
				name: "lib",
				version: "1.0.0",
				bin: { "lib-command": "cli.js" },
			}),
		);
		write("packages/lib/cli.js", "#!/usr/bin/env node\n");
		const pnpm = commandForPlatform("pnpm", [
			"install",
			"--config.confirmModulesPurge=false",
			"--lockfile-only",
			"--offline",
		]);
		const init = spawnSync(pnpm.command, pnpm.args, {
			cwd: root,
			env,
			encoding: "utf8",
		});
		assert.equal(init.status, 0, init.stderr);
		check();
		const before = installDigest(root);
		assert.ok(before);
		const state = file("node_modules/.pnpm-workspace-state-v1.json");
		const validated = statSync(state).mtimeMs;
		check();
		assert.equal(statSync(state).mtimeMs, validated);
		assert.equal(readFileSync(file("count"), "utf8"), "xx");
		const lib = readFileSync(file("packages/lib/package.json"), "utf8");
		write("packages/lib/other.ts", "export {};");
		assert.equal(installDigest(root), before);
		write(
			"packages/lib/package.json",
			JSON.stringify({ name: "lib", version: "1.0.1" }),
		);
		assert.notEqual(installDigest(root), before);
		write("packages/lib/package.json", lib);
		const link = file("node_modules/lib");
		rmSync(link, { recursive: true });
		assert.equal(installDigest(root), undefined);
		check();
		assert.ok(existsSync(join(link, "package.json")));
		const bin = "node_modules/.bin/lib-command";
		const wrapper = readFileSync(file(bin));
		write(bin, "broken");
		check();
		assert.deepEqual(readFileSync(file(bin)), wrapper);
		const time = statSync(file("package.json")).mtime;
		write("package.json", manifest.replace('"lib":', '"missing":'));
		utimesSync(file("package.json"), time, time);
		check(false);
		write("package.json", manifest);
		check();
		const lock = readFileSync(file("pnpm-lock.yaml"), "utf8");
		write("pnpm-lock.yaml", "lockfileVersion: '9.0'\nimporters: {}\n");
		check(false);
		write("pnpm-lock.yaml", lock);
		check();
		write("prepare.cjs", "process.exit(1)");
		check(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
