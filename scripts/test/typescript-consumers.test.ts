import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import ts from "typescript";

const root = join(import.meta.dirname, "../..");

it("Pulumi resolves the workspace compiler for both entry points", () => {
	const pulumi = createRequire(
		join(root, "packages/internal/providers/iac/pulumi/package.json"),
	);
	assert.equal(ts.version, "7.1.2");
	assert.equal(pulumi("@pulumi/pulumi/typescript-shim"), ts);
	const utils = pulumi("@pulumi/pulumi/tsutils");
	assert.equal(pulumi(utils.typeScriptRequireStrings().typescriptRequire), ts);
	assert.equal(
		utils.loadTypeScriptCompilerOptions(join(root, "tsconfig.base.json"))
			.target,
		"es2022",
	);
});

it("Vercel reads config and rewrites Hydrogen handlers with the 7.1 AST", () => {
	const cli = createRequire(join(root, "tools/vercel-cli/package.json"));
	const vercel = createRequire(cli.resolve("vercel/package.json"));
	const builder = createRequire(vercel.resolve("@vercel/node"));
	const config = createRequire(builder.resolve("@vercel/static-config"));
	const { Project, SyntaxKind, Node } = config("ts-morph");
	assert.equal(SyntaxKind, ts.SyntaxKind);
	const dir = mkdtempSync(join(tmpdir(), "vercel-config-"));
	try {
		const file = join(dir, "server.ts");
		writeFileSync(
			file,
			'export const config = {runtime: "nodejs", regions: ["iad1"]};\nexport default {async fetch(req, env) {return caches.open(env.region)}}',
		);
		const project = new Project();
		assert.deepEqual(
			builder("@vercel/static-config").getConfig(project, file),
			{ runtime: "nodejs", regions: ["iad1"] },
		);
		const source = project.addSourceFileAtPath(file);
		const object = source.getDescendantsOfKind(
			SyntaxKind.ObjectLiteralExpression,
		)[0];
		assert.equal(
			object.getParentIfKind(SyntaxKind.VariableDeclaration).getName(),
			"config",
		);
		assert.deepEqual(
			object
				.getProperties()[0]
				.getChildren()
				.map((n: { getText(): string }) => n.getText()),
			["runtime", ":", '"nodejs"'],
		);
		const assignment = source.getDescendantsOfKind(
			SyntaxKind.ExportAssignment,
		)[0];
		const method = assignment
			.getFirstChildByKind(SyntaxKind.ObjectLiteralExpression)
			.getProperty("fetch");
		assert.equal(method.getParameters()[1].getName(), "env");
		const call = method.getDescendantsOfKind(SyntaxKind.CallExpression)[0];
		assert.ok(Node.isCallExpression(call));
		call.replaceWithText("undefined");
		assignment.replaceWithText(
			`export default async function(req) ${method.getBody().getText()}`,
		);
		assert.match(
			source.getFullText(),
			/async function\(req\) \{return undefined\}$/u,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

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
