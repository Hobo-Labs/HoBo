import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const proof = fileURLToPath(new URL("../proof/duration.py", import.meta.url));
const result = spawnSync("python3", [proof], {
	env: {
		...process.env,
		PYTHONPATH: process.env.BUDGET_Z3_PYTHONPATH ?? process.env.PYTHONPATH,
	},
	stdio: "inherit",
});
if (result.error) throw result.error;
assert.equal(result.status, 0);
