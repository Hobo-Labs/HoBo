import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

it("reparses a source file that a program still holds", () => {
	const dir = mkdtempSync(join(tmpdir(), "typescript-consumers-"));
	try {
		const path = join(dir, "held.ts");
		const source = "export const x = 1;\n";
		writeFileSync(path, source);
		const program = ts.createProgram([path], { noLib: true });
		assert.ok(program.getSourceFile(path));
		for (let pass = 0; pass < 2; pass += 1) {
			const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
			assert.ok("parseDiagnostics" in file);
			assert.deepEqual(file.parseDiagnostics, []);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
