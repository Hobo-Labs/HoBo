import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { runChecks } from "../dev/verify-checks.mts";
import { verificationEnv } from "../dev/verify-full.mts";

it("keeps generated files out of the root unit cache while tracking test sources", () => {
	const config = JSON.parse(
		readFileSync(new URL("../../turbo.json", import.meta.url), "utf8"),
	);
	for (let index = 0; index < 4; index++) {
		const inputs: string[] = config.tasks[`//#test:unit:root:${index}`].inputs;
		for (const directory of ["dist", "node_modules", ".astro", ".turbo"])
			assert.ok(inputs.includes(`!**/${directory}/**`));
		for (const input of ["vitest.config.ts", "package.json"])
			assert.ok(inputs.includes(input));
		assert.ok(inputs.includes("test/setup/**") || inputs.includes("test/**"));
	}
});

it("keeps runner caches stable across steps and honors the caller's paths", () => {
	const root = resolve("workspace");
	const warm = verificationEnv(root, {});
	assert.equal(
		warm.NODE_COMPILE_CACHE,
		join(root, "node_modules/.cache/node-compile-cache"),
	);
	assert.equal(
		warm.BUN_RUNTIME_TRANSPILER_CACHE_PATH,
		join(root, "node_modules/.cache/bun"),
	);
	const custom = {
		...warm,
		TURBO_CACHE: "remote:rw",
		VITEST_FS_MODULE_CACHE_PATH: resolve("vitest"),
		NODE_COMPILE_CACHE: resolve("node"),
	};
	assert.deepEqual(verificationEnv(root, custom), custom);
});

it("reuses one isolated local cache per tool in both benchmark phases", () => {
	const root = resolve("workspace");
	const dir = resolve("benchmark");
	const original = {
		TURBO_CACHE: "remote:rw",
		TURBO_CACHE_DIR: resolve("warm"),
		HOBO_LINT_CACHE_DIR: resolve("lint"),
	};
	const cold = verificationEnv(root, original, dir);
	assert.equal(cold.TURBO_CACHE, "local:rw");
	assert.equal(
		cold.HOBO_VERIFY_RUNTIME,
		[process.platform, process.arch, process.version].join("-"),
	);
	assert.equal(original.TURBO_CACHE, "remote:rw");
	assert.equal(cold.TURBO_CACHE_DIR, join(dir, "turbo"));
	assert.equal(cold.HOBO_BUILD_CACHE_DIR, join(dir, "build"));
	assert.equal(cold.HOBO_LINT_CACHE_DIR, join(dir, "lint"));
	assert.equal(cold.HOBO_LINT_SEED, "0");
	assert.equal(cold.VITEST_FS_MODULE_CACHE_PATH, join(dir, "vitest"));
	assert.equal(cold.NODE_COMPILE_CACHE, join(dir, "node-compile-cache"));
	assert.equal(cold.BUN_RUNTIME_TRANSPILER_CACHE_PATH, join(dir, "bun"));
	assert.deepEqual(verificationEnv(root, cold), cold);
});

it("anchors a relative TMPDIR and derived caches before entering a package", () => {
	const root = resolve("workspace");
	const isolated = join("scratch", "benchmark");
	const env = verificationEnv(root, { TMPDIR: "scratch" }, isolated);
	assert.equal(env.TMPDIR, join(root, "scratch"));
	for (const [key, value] of Object.entries(env)) {
		if (
			!key.endsWith("_DIR") &&
			!key.endsWith("_PATH") &&
			key !== "NODE_COMPILE_CACHE"
		)
			continue;
		assert.ok(value);
		assert.equal(resolve(root, "apps/cli", value), resolve(root, value), key);
		assert.ok(value.startsWith(join(root, isolated)), key);
	}
});

if (process.platform !== "win32") {
	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		it(`drains the benchmark on ${signal} before removing isolated files`, async () => {
			const root = mkdtempSync(join(tmpdir(), "verify-interrupt-"));
			const runner = fileURLToPath(
				new URL("../dev/verify-full.mts", import.meta.url),
			);
			const wrappers = new URL("../lib/build-cache.mts", import.meta.url).href;
			try {
				writeFileSync(
					join(root, "package.json"),
					JSON.stringify({ type: "commonjs" }),
				);
				writeFileSync(
					join(root, "pnpm"),
					`#!/usr/bin/env node
const {existsSync, mkdirSync, writeFileSync} = require("node:fs");
import(${JSON.stringify(wrappers)}).then(({wrapperDirectory}) => {
	const cache = process.env.HOBO_BUILD_CACHE_DIR;
	const wrapper = wrapperDirectory(cache);
	mkdirSync(cache, {recursive: true});
	mkdirSync(wrapper, {recursive: true});
	const timer = setTimeout(() => process.exit(2), 3000);
	process.once("${signal}", () => setTimeout(() => {
		if (existsSync(cache) && existsSync(wrapper)) writeFileSync("drained", wrapper);
		clearTimeout(timer);
	}, 50));
	console.log("ready");
});
`,
					{ mode: 0o755 },
				);
				const child = spawn(process.execPath, [runner, "--benchmark"], {
					cwd: root,
					env: {
						...process.env,
						TMPDIR: root,
						PATH: [root, process.env.PATH].join(delimiter),
					},
					timeout: 8000,
					killSignal: "SIGKILL",
				});
				const done = once(child, "close");
				child.stdout.once("data", () => child.kill(signal));
				const [code] = await done;
				assert.equal(code, 128 + constants.signals[signal]);
				const wrapper = readFileSync(join(root, "drained"), "utf8");
				assert.equal(existsSync(join(root, wrapper)), false);
				assert.deepEqual(
					readdirSync(root).filter((name) =>
						name.startsWith("hobo-verification-"),
					),
					[],
				);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	}
}

it("runs independent checks once, bounded by the pool size", async () => {
	const names = ["one", "two", "three", "four"];
	const started: string[] = [];
	let active = 0;
	let peak = 0;
	const code = await runChecks(
		names,
		async (name) => {
			started.push(name);
			peak = Math.max(peak, ++active);
			await Promise.resolve();
			active--;
			return 0;
		},
		2,
	);
	assert.equal(code, 0);
	assert.equal(peak, 2);
	assert.deepEqual(started, names);
});

it("drains active checks on failure without scheduling more", async () => {
	const events: string[] = [];
	const code = await runChecks(
		["bad", "slow", "later"],
		async (name) => {
			events.push(name);
			if (name === "bad") return 17;
			await Promise.resolve();
			events.push("done");
			return 0;
		},
		2,
	);
	assert.equal(code, 17);
	assert.deepEqual(events, ["bad", "slow", "done"]);
});

it("runs test dependency lint after a successful boundary scan while unrelated work proceeds", async () => {
	for (const status of [0, 17]) {
		const events: string[] = [];
		const code = await runChecks(
			["lint:boundaries", "lint:test-deps", "other"],
			async (name) => {
				events.push(name);
				if (name !== "lint:boundaries") return 0;
				await Promise.resolve();
				events.push("finished");
				return status;
			},
			2,
		);
		assert.equal(code, status);
		assert.deepEqual(events, [
			"lint:boundaries",
			"other",
			"finished",
			...(status === 0 ? ["lint:test-deps"] : []),
		]);
	}
});
