import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { verificationEnv } from "../dev/verify-full.mts";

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
