import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { expect } from "vitest";

const root = process.env.HOBO_SCRIPTS_READS_ROOT;
const file = expect.getState().testPath;
if (root && file) {
	process.env.HOBO_SCRIPTS_READS_TEST = relative(root, file);
	readFileSync(file);
}
