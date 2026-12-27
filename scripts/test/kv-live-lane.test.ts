import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readsLiveTree } from "../lib/live-tree.mts";

readsLiveTree(
	"**/package.json",
	"packages/internal/{data/kv,runtime/wasm,providers/runtime/dapr,providers/data}/**/*.ts",
);

const SERVER = "#!/bin/sh\necho fake server\n";

function runLane(copied: string, summary: string) {
	const dir = mkdtempSync(join(tmpdir(), "kv-live-lane-"));
	const calls = join(dir, "calls");
	writeFileSync(join(dir, "server"), copied);
	chmodSync(join(dir, "server"), 0o755);
	const commands = {
		docker: `echo "$1" >>"${calls}"\ncase "$1" in create) echo cid ;; cp) cp "${dir}/server" "$3" ;; esac`,
		pnpm: `echo "pnpm $HOBO_VALKEY_SERVER_BIN $HOBO_DAPRD_BIN" >>"${calls}"\necho "${summary}"`,
	};
	for (const [name, body] of Object.entries(commands)) {
		writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`);
		chmodSync(join(dir, name), 0o755);
	}
	const { status } = spawnSync("bash", ["scripts/ci/lanes/kv-live.sh"], {
		env: {
			...process.env,
			LANE_TMP: dir,
			PATH: `${dir}:${process.env.PATH}`,
		},
	});
	return {
		status,
		calls: readFileSync(calls, "utf8").trim().split("\n"),
		server: `pnpm ${dir}/valkey-server ${dir}/daprd`,
	};
}

test("runs the suites against the pinned binaries and removes their containers", () => {
	const { status, calls, server } = runLane(SERVER, "Tests  34 passed (34)");
	assert.equal(status, 0);
	assert.deepEqual(calls, [
		"create",
		"cp",
		"create",
		"cp",
		server,
		server,
		server,
		server,
		"rm",
	]);
});

test("fails when a live suite skips its tests", () => {
	const { status, calls } = runLane(SERVER, "Tests  8 passed | 33 skipped");
	assert.equal(status, 1);
	assert.equal(calls.at(-1), "rm");
});

test("fails before any suite when the server cannot run", () => {
	const { status, calls } = runLane("#!/bin/sh\nexit 1\n", "unused");
	assert.notEqual(status, 0);
	assert.deepEqual(calls, ["create", "cp", "rm"]);
});

function reachesLane(file: string): boolean {
	const scope = readFileSync("scripts/ci/lanes/kv-live.scope.sh", "utf8");
	const entries = scope.match(/^ {4}\S+(?= \\$|\)"$)/gmu) ?? [];
	const { stdout } = spawnSync(
		process.execPath,
		[
			"--experimental-strip-types",
			"--no-warnings",
			"scripts/ci/job-scope.mts",
			"--base=HEAD",
			"--product-only",
			...entries.map((entry) => entry.trim()),
		],
		{ encoding: "utf8", input: `${file}\n` },
	);
	return stdout.split("\n").includes("run=true");
}

test("runs for changes the live suites depend on and skips the rest", () => {
	for (const file of [
		"packages/internal/data/kv/src/ephemeral-state.ts",
		"packages/internal/data/kv/contracts/pacts/ephemeral-state-executor.pact.json",
		"packages/internal/data/core/src/index.ts",
		"packages/internal/providers/data/upstash/src/rest-executor.ts",
		"packages/internal/providers/runtime/dapr/src/actor-journal.ts",
		"packages/internal/providers/runtime/dapr/test/support/dapr-deployment.ts",
		"packages/internal/testing/conformance/src/actor-process.ts",
		"scripts/ci/lanes/kv-live.sh",
		"scripts/ci/lanes/kv-live.json",
	])
		assert.equal(reachesLane(file), true, file);
	assert.equal(
		reachesLane("packages/internal/providers/data/convex/src/index.ts"),
		false,
	);
	assert.equal(reachesLane("docs/ci/lanes.md"), false);
});
