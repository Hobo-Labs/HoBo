import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { packageDirForName } from "../lib/workspace-packages.mts";
import {
	resetCliSdkDist,
	rewriteCliSdkOutputs,
	runCliSdkBundle,
} from "../release/run-cli-sdk-bundle.mts";

const root = join(import.meta.dirname, "../..");

it("rewrites CLI imports and records the exact transformed output", async () => {
	const dir = await mkdtemp(join(tmpdir(), "hobo-cli-scope-provenance-"));
	try {
		await mkdir(join(dir, "dist"));
		const file = join(dir, "dist/index.js");
		const source = 'import "@hobo/core";\n';
		await writeFile(file, source);
		const outputs = {
			"dist/index.js": createHash("sha256").update(source).digest("hex"),
		};
		rewriteCliSdkOutputs(dir, outputs, { "@hobo/core": "@hobo-labs/core" });
		const result = await readFile(file, "utf8");
		assert.match(result, /@hobo-labs\/core/);
		assert.equal(
			outputs["dist/index.js"],
			createHash("sha256").update(result).digest("hex"),
		);
		await writeFile(file, "tampered");
		assert.throws(
			() => rewriteCliSdkOutputs(dir, outputs, {}),
			/changed before rewrite/,
		);
		assert.throws(
			() => rewriteCliSdkOutputs(dir, { "dist/../escape": "" }, {}),
			/unsafe CLI bundle output path/,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it("refuses an unreviewed declaration package license before producing a bundle", async () => {
	const temp = await mkdtemp(join(tmpdir(), "hobo-cli-declaration-license-"));
	try {
		await cp(
			join(root, "pnpm-workspace.yaml"),
			join(temp, "pnpm-workspace.yaml"),
		);
		for (const name of [
			"commands",
			"cli-shell",
			"app-loader",
			"app-scaffold",
			"deployment-client",
			"app-build",
			"codegen",
			"patterns",
			"economics-backend-routing",
		]) {
			const dir = packageDirForName(`@hobo/${name}`, root);
			assert.ok(dir, `no workspace package for @hobo/${name}`);
			await mkdir(join(temp, dir), { recursive: true });
			await cp(
				join(root, dir, "package.json"),
				join(temp, dir, "package.json"),
			);
		}
		await mkdir(join(temp, "external/ts-autocode/packages/training"), {
			recursive: true,
		});
		await cp(
			join(root, "external/ts-autocode/packages/training/package.json"),
			join(temp, "external/ts-autocode/packages/training/package.json"),
		);
		await writeFile(
			join(temp, "packages/economics/backend-routing/LICENSE"),
			"unreviewed license\n",
		);
		await assert.rejects(
			runCliSdkBundle(temp, join(temp, "out")),
			/declaration license changed/,
		);
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
});

it("removes copied stale output without touching the workspace package", async () => {
	const temp = await mkdtemp(join(tmpdir(), "hobo-cli-dist-reset-"));
	const source = join(temp, "packages/core/commands");
	const staging = join(temp, "staging");
	try {
		await mkdir(join(source, "dist"), { recursive: true });
		await mkdir(join(staging, "dist"), { recursive: true });
		await writeFile(join(source, "dist", "source.js"), "source");
		await writeFile(join(staging, "dist", "stale.js"), "stale");
		resetCliSdkDist(temp, staging);
		assert.equal(existsSync(join(staging, "dist")), false);
		assert.equal(existsSync(join(source, "dist", "source.js")), true);
		assert.throws(
			() => resetCliSdkDist(temp, source),
			/must not be the source package/,
		);
		assert.equal(existsSync(join(source, "dist", "source.js")), true);
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
});
