import "../../test/setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

import { isSchemaToolsOutput } from "../checks/generated-output-paths.mts";

const guard = fileURLToPath(
	new URL("../checks/generated-files.mts", import.meta.url),
);
const relaySource =
	"packages/internal/providers/ci/gh-actions/templates/hobo-ci-host.yml";
const relayOutput = "apps/relay/src/_generated-assets/relay-assets.ts";

function runGuard(
	paths: readonly string[],
	content = "fixture\n",
): number | null {
	const dir = mkdtempSync(join(tmpdir(), "hobo-relay-generated-guard-"));
	const env = { ...process.env };
	for (const key of Object.keys(env))
		if (key.startsWith("GIT_")) delete env[key];
	env.GIT_CONFIG_NOSYSTEM = "1";
	env.GIT_CONFIG_GLOBAL = join(dir, "gitconfig");
	writeFileSync(env.GIT_CONFIG_GLOBAL, "");
	try {
		execFileSync("git", ["init", "--quiet"], { cwd: dir, env });
		for (const path of paths) {
			mkdirSync(dirname(join(dir, path)), { recursive: true });
			writeFileSync(join(dir, path), content);
		}
		execFileSync("git", ["add", "--", ...paths], { cwd: dir, env });
		return spawnSync(process.execPath, [guard], {
			cwd: dir,
			env,
			encoding: "utf8",
		}).status;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

it("permits the relay asset with its own source, but not unrelated generated files", () => {
	assert.equal(runGuard([relaySource, relayOutput]), 0);
	assert.notEqual(
		runGuard([relaySource, relayOutput, "other/src/_generated/unrelated.ts"]),
		0,
	);
});

it("refuses the relay asset alone when its generator cannot confirm it", () => {
	assert.notEqual(runGuard([relayOutput]), 0);
});

it("permits generated CUE parsers changed with their cue-ts generator", () => {
	const output = "packages/a/b/src/_generated/cue/parse.ts";
	assert.equal(runGuard(["tools/cue-ts/generate.go", output]), 0);
	assert.notEqual(runGuard(["tools/cue-ts/README.md", output]), 0);
});

it("permits a regenerated relay catalog with its offer source", () => {
	const input = "apps/relay/offers/vercel-queues.provider.yaml";
	const output = "apps/relay/src/_generated-assets/relay-offers.ts";
	assert.equal(runGuard([input, output]), 0);
	assert.notEqual(runGuard([output]), 0);
	assert.notEqual(runGuard([input, output, relayOutput]), 0);
});

it("lets codegen confirm schema-tools output under every discovery root", () => {
	for (const file of [
		"packages/core/src/_generated/cue/parse.ts",
		"packages/internal/core/kernel/src/_generated/a_pb.ts",
		"packages/internal/providers/ci/vercel/src/_generated/a_pb.ts",
		"apps/relay/src/_generated/a_pb.ts",
		"examples/ci-runner-balancing/src/_generated/cue/data_models/parse.ts",
		"tools/schema-tools/src/_generated/a_pb.ts",
	])
		assert.equal(isSchemaToolsOutput(file), true, file);
	for (const file of [
		"examples/a/b/src/_generated/a_pb.ts",
		"other/src/_generated/a_pb.ts",
		"examples/a/_generated/a_pb.ts",
	])
		assert.equal(isSchemaToolsOutput(file), false, file);
});

it("keeps Pact JS and Rust artifacts out of Git under ordinary filenames", () => {
	for (const marker of ["pact-js", "pactRust"]) {
		const generated = JSON.stringify({
			metadata: { [marker]: { version: "1" } },
		});
		assert.equal(runGuard(["contracts/Consumer-Provider.json"], generated), 1);
		assert.equal(runGuard(["contracts/Café.json"], generated), 1);
	}
	assert.equal(
		runGuard(["contracts/source.json"], JSON.stringify({ examples: [] })),
		0,
	);
});

it("rejects new static Pact files without requiring generator metadata", () => {
	for (const path of ["contracts/defaults.pact.json", "test/Café.PACT.JSON"]) {
		assert.equal(runGuard([path], "{}"), 1);
	}
});
