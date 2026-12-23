import { findPackageJSON } from "node:module";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { expect } from "vitest";

const { testPath } = expect.getState();
const manifest =
	testPath === undefined ? undefined : findPackageJSON(pathToFileURL(testPath));
if (manifest === undefined)
	throw new Error(`No package owns the test file ${testPath ?? "(unknown)"}`);
process.chdir(dirname(manifest));
