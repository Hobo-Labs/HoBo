import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	unpinnedNodeFindings,
	unpinnedRootLanes,
} from "../checks/pinned-node-entrypoints.mts";

const HOOK_RUN = `run() {
	node --experimental-strip-types scripts/dev/run-script.mts "$@"
}`;

function hookConfig(command: string): string {
	return JSON.stringify({ hooks: [{ command }] }, null, 2);
}

describe("unpinnedNodeFindings", () => {
	it("rejects a git hook that starts node before resolving the pin", () => {
		assert.deepEqual(
			unpinnedNodeFindings(".githooks/pre-commit", HOOK_RUN).map(
				({ line }) => line,
			),
			[2],
		);
		assert.deepEqual(
			unpinnedNodeFindings(
				".githooks/pre-commit",
				`use_pinned_node "$PWD" pre-commit || exit 1\n${HOOK_RUN}`,
			),
			[],
		);
	});

	it("rejects an agent hook that starts guards with the PATH node", () => {
		const guard = "node scripts/agent/source-policy.mts";
		const file = ".claude/settings.json";
		assert.equal(unpinnedNodeFindings(file, hookConfig(guard)).length, 1);
		assert.deepEqual(
			unpinnedNodeFindings(
				file,
				hookConfig(`sh scripts/dev/with-pinned-node.sh ${guard}`),
			),
			[],
		);
		assert.deepEqual(
			unpinnedNodeFindings(
				file,
				hookConfig("node scripts/agent/secret-policy.mts --format=claude"),
			),
			[],
		);
	});
});

describe("unpinnedRootLanes", () => {
	it("rejects a root script that starts a lane with the PATH node", () => {
		const wrapper = "sh scripts/dev/with-pinned-node.sh";
		const manifest = {
			scripts: {
				"agent:check":
					"node --experimental-strip-types scripts/dev/preflight.mts agent:check",
				"test:file": "vitest run --no-isolate",
				"test:scripts":
					"node scripts/ci/root-build.mts build && node scripts/dev/run-tests.ts --category=scripts",
				"test:changed": `${wrapper} node scripts/dev/run-changed-tests.mts`,
				"docs:okf": "node scripts/checks/okf-docs.mts",
				"test:unit:root:0": "node scripts/dev/run-tests.ts --shard=0/4",
			},
		};
		assert.deepEqual(
			unpinnedRootLanes(JSON.stringify(manifest, null, 2)).map(
				({ line }) => line,
			),
			[3, 4, 5],
		);
	});
});
