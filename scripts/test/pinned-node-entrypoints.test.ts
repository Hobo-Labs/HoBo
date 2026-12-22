import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { unpinnedNodeFindings } from "../checks/pinned-node-entrypoints.mts";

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
