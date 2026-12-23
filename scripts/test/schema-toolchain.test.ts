import "../../test/setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

test("schema policy covers nested projects, imports, aliases and benchmark evidence", (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "schema-policy-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	for (const file of [
		"mise.toml",
		"mise.lock",
		"tools/repo-root/src/cue-binary.ts",
		"tools/cue-ts/go.mod",
		"tools/schema-tools/package.json",
		"packages/internal/core/kernel/src/protobuf.ts",
		"scripts/checks/schema-codecs.tsv",
	]) {
		mkdirSync(dirname(join(cwd, file)), { recursive: true });
		copyFileSync(file, join(cwd, file));
	}
	execFileSync("git", ["init", "--quiet"], { cwd });
	const folder = join(cwd, "examples/subproject");
	mkdirSync(folder, { recursive: true });
	const check = (source: string, dependencies = {}) => {
		writeFileSync(
			join(folder, "package.json"),
			JSON.stringify({ optionalDependencies: dependencies }),
		);
		writeFileSync(join(folder, "binary.mjs"), source);
		execFileSync("git", ["add", "."], { cwd });
		return spawnSync(
			process.execPath,
			[resolve("scripts/checks/schema-toolchain.mts")],
			{ cwd, encoding: "utf8" },
		);
	};
	const good = check('import {fromBinary} from "@hobo/core/protobuf"');
	assert.equal(good.status, 0, good.stderr);
	assert.equal(
		check('const { fromJson } = await import("@bufbuild/protobuf")').status,
		0,
	);
	for (const source of [
		'import {toBinary as encode} from "@bufbuild/protobuf"',
		'export * from "@bufbuild/protobuf"',
		'export {fromBinary} from "@bufbuild/protobuf"',
		'import {read} from "./protobuf-codec.js"',
		'require("protobufjs/minimal")',
		'import("google-protobuf")',
		'import {BinaryWriter} from "@bufbuild/protobuf/wire"',
	]) {
		assert.match(check(source).stderr, /adapter|unapproved|binary codecs/u);
	}
	for (const spec of [
		"npm:protobufjs@8.8.1",
		"npm:@protobuf-ts/runtime@2",
		"npm:pbf@4",
	])
		assert.match(check("", { other: spec }).stderr, /unapproved schema tool/u);
	const registry = join(cwd, "packages/internal/core/kernel/src/protobuf.ts");
	const original = readFileSync(registry, "utf8");
	const winner = '"hobo.fleet.WorkReceipt",';
	for (const replacement of [
		`// ${winner}`,
		`${winner} 'hobo.fleet.SessionClose',`,
	]) {
		writeFileSync(registry, original.replace(winner, replacement));
		assert.match(check("").stderr, /codec registry|protobufjs win/u);
	}
	writeFileSync(registry, original);
	writeFileSync(join(cwd, "scripts/checks/schema-codecs.tsv"), "header\n");
	assert.match(check("").stderr, /consistent protobufjs win/u);
});
