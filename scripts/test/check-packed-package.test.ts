import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import { packedPackageProblems } from "../release/check-packed-package.mts";

const root = mkdtempSync(join(tmpdir(), "packed-package-"));
after(() => rmSync(root, { recursive: true, force: true }));

function problemsOf(version: string, built: readonly string[]): string[] {
	const dir = mkdtempSync(join(root, "package-"));
	mkdirSync(join(dir, "dist"));
	for (const file of built) writeFileSync(join(dir, "dist", file), "");
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({
			name: "sample",
			version,
			files: ["dist"],
			main: "./dist/index.js",
			exports: {
				".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
				"./internal": null,
			},
		}),
	);
	return packedPackageProblems(dir);
}

const BUILT = ["index.js", "index.d.ts"];

it("accepts a package that holds every entry point it declares", () => {
	assert.deepEqual(problemsOf("0.1.0", BUILT), []);
});

it("refuses what npm pack accepts: a missing file or an invalid version", () => {
	assert.deepEqual(problemsOf("0.1.0", ["index.js"]), [
		"sample: dist/index.d.ts is declared but not packed",
	]);
	for (const version of ["0.1", "0.01.0"])
		assert.deepEqual(problemsOf(version, BUILT), [
			`sample: version ${version} is not a semantic version`,
		]);
});
