import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

test("relay binary selection rejects aliases, alternate codecs and direct imports", (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "relay-selection-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const workspace = join(cwd, "packages/internal/providers/ci/gh-actions");
	const cache = join(workspace, "src/relay-cache");
	mkdirSync(cache, { recursive: true });
	const check = (source: string, extra = {}) => {
		writeFileSync(
			join(workspace, "package.json"),
			JSON.stringify({ dependencies: { protobufjs: "8.8.1", ...extra } }),
		);
		writeFileSync(join(cache, "sessions.ts"), source);
		return spawnSync(
			process.execPath,
			[resolve("scripts/checks/relay-codec.mts")],
			{ cwd, encoding: "utf8" },
		);
	};
	writeFileSync(
		join(cache, "binary.ts"),
		'import pb from "protobufjs/light.js"',
	);
	assert.equal(check('import { stateBinary } from "./binary.js"').status, 0);
	assert.match(
		check("", { protobufjs: "7.6.4" }).stderr,
		/requires protobufjs/,
	);
	assert.match(check("", { other: "npm:protobufjs@7" }).stderr, /Unapproved/);
	assert.match(check("", { "google-protobuf": "3" }).stderr, /Unapproved/);
	for (const source of [
		'import { toBinary as write } from "@bufbuild/protobuf"',
		'import pb from "protobufjs/light.js"',
		'import("@bufbuild/protobuf/wire")',
	])
		assert.match(check(source).stderr, /must use the relay binary adapter/);
});
