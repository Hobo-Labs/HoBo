import assert from "node:assert/strict";
import { it } from "node:test";
import ts from "typescript-native";

it("reports native syntax errors to legacy source scanners", () => {
	const file = ts.createSourceFile(
		"broken.ts",
		"const x = ;",
		ts.ScriptTarget.Latest,
	);
	assert.ok("parseDiagnostics" in file);
	const diagnostics = file.parseDiagnostics;
	assert.ok(Array.isArray(diagnostics));
	assert.equal(diagnostics[0].code, 1109);
	assert.equal(diagnostics[0].start, 10);
	assert.equal(file.parseDiagnostics, diagnostics);
});
