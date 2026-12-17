import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import ts from "typescript";
import { parse, read } from "./routing-syntax.mts";

function properties(node: ts.Node | undefined) {
	ok(node && ts.isObjectLiteralExpression(node));
	const result = new Map<string, ts.Expression>();
	for (const property of node.properties) {
		ok(ts.isPropertyAssignment(property) && ts.isIdentifier(property.name));
		ok(!result.has(property.name.text));
		result.set(property.name.text, property.initializer);
	}
	return result;
}
function contract(file: ts.SourceFile, name: string, kind: string) {
	const declarations = file.statements.filter(
		(s): s is ts.ClassDeclaration =>
			ts.isClassDeclaration(s) && s.name?.text === name,
	);
	strictEqual(declarations.length, 1);
	const base = declarations[0]?.heritageClauses?.[0]?.types[0]?.expression;
	ok(base && ts.isCallExpression(base));
	strictEqual(base.expression.getText(), kind);
	strictEqual(base.arguments[0]?.getText(), JSON.stringify(name));
	return properties(base.arguments[1]);
}
function members(expr: ts.Expression | undefined) {
	ok(expr && ts.isArrayLiteralExpression(expr));
	return expr.elements.map((e) => e.getText());
}
function receiptFields(node: ts.Node | undefined) {
	return new Map(
		[...properties(node)].map(([key, value]) => [key, value.getText()]),
	);
}
const aggregate = parse(
	read("../dist/domain/stations/TrafficRoute.aggregate.js"),
);
const results = new Map([
	[
		"lowerTtl",
		{ appliedTtlSeconds: "TtlSeconds", waitedSeconds: "Schema.Int" },
	],
	["applyWeight", { appliedWeightPercent: "RampWeightPercent" }],
	[
		"observeHealth",
		{
			healthy: "Schema.Boolean",
			observedAtMs: "EpochMs",
			summary: "NonEmptyReason",
		},
	],
	["restoreIncumbent", { restored: "Schema.Boolean" }],
	["restoreTtl", { restoredAtMs: "EpochMs", appliedTtlSeconds: "TtlSeconds" }],
] as const);
export function receipts(file: ts.SourceFile) {
	imports(file);
	const backend = contract(
		file,
		"TrafficRoutingBackend",
		"Domain.ExternalSystem",
	);
	const pending = new Set<string>();
	for (const [op, fields] of results) {
		const operation = properties(backend.get(op));
		deepStrictEqual(
			receiptFields(operation.get("success")),
			new Map(Object.entries(fields)),
		);
		deepStrictEqual(members(operation.get("error")), [
			"RoutingMutationAmbiguous",
		]);
		pending.add(`backend.${op}`);
	}
	const commands = new Set([
		"RecordTtlLowered",
		"RecordRampStep",
		"RollbackTrafficCutover",
		"CompleteTrafficCutover",
	]);
	const refused = "CutoverPreconditionRefused";
	deepStrictEqual(
		members(
			contract(aggregate, "FlagCutoverReconciliation", "Domain.Command").get(
				"rejects",
			),
		),
		[refused],
	);
	function check(fields: Map<string, ts.Expression>) {
		const execute = fields.get("execute"),
			success = fields.get("success"),
			error = fields.get("error");
		ok(execute && ts.isCallExpression(execute));
		const call = execute.expression.getText();
		if (pending.delete(call)) {
			const expected = properties(backend.get(call.slice("backend.".length)));
			ok(
				success &&
					ts.isCallExpression(success) &&
					success.expression.getText() === "Schema.Struct",
			);
			strictEqual(success.arguments.length, 1);
			deepStrictEqual(
				receiptFields(success.arguments[0]),
				receiptFields(expected.get("success")),
			);
			deepStrictEqual([error?.getText()], members(expected.get("error")));
			return;
		}
		if (call === "flagReconciliation") {
			strictEqual(success, undefined);
			strictEqual(error, undefined);
			return;
		}
		const pipe = execute.expression;
		ok(
			ts.isPropertyAccessExpression(pipe) &&
				pipe.name.text === "pipe" &&
				ts.isCallExpression(pipe.expression),
		);
		const dispatch = pipe.expression;
		const operation = dispatch.expression;
		ok(ts.isPropertyAccessExpression(operation));
		if (
			operation.expression.getText() === "backend" &&
			operation.name.text === "restoreTtl"
		) {
			strictEqual(success, undefined);
			strictEqual(error, undefined);
			return;
		}
		strictEqual(operation.expression.getText(), "routes");
		strictEqual(operation.name.text, "send");
		const sent = dispatch.arguments[0];
		ok(sent && ts.isNewExpression(sent));
		const command = sent.expression.getText();
		if (command && commands.delete(command)) {
			strictEqual(success, undefined);
			ok(
				error &&
					ts.isCallExpression(error) &&
					error.expression.getText() === "Schema.Union",
			);
			strictEqual(error.arguments.length, 1);
			const rejects = members(
				contract(aggregate, command, "Domain.Command").get("rejects"),
			);
			deepStrictEqual(rejects, ["CutoverNotInProgress", refused]);
			deepStrictEqual(members(error.arguments[0]), rejects);
			return;
		}
		strictEqual(error, undefined);
		strictEqual(command, "FlagCutoverReconciliation");
		strictEqual(success?.getText(), "Schema.Int");
	}
	function finish() {
		strictEqual(pending.size + commands.size, 0);
	}
	return { check, finish };
}
const origins = new Map([
	["effect/Schema", ["Schema"]],
	[
		"./ids.js",
		["TtlSeconds", "RampWeightPercent", "EpochMs", "NonEmptyReason"],
	],
	[
		"./TrafficRoute.aggregate.js",
		["CutoverNotInProgress", "CutoverPreconditionRefused"],
	],
] as const);
function imports(file: ts.SourceFile) {
	for (const [source, names] of origins) {
		const statements = file.statements.filter(
			(s): s is ts.ImportDeclaration =>
				ts.isImportDeclaration(s) &&
				s.moduleSpecifier.getText() === JSON.stringify(source),
		);
		strictEqual(statements.length, 1);
		const binding = statements[0]?.importClause?.namedBindings;
		ok(binding);
		if (source === "effect/Schema") {
			ok(ts.isNamespaceImport(binding) && binding.name.text === "Schema");
		} else {
			ok(ts.isNamedImports(binding));
			for (const name of names)
				strictEqual(
					binding.elements.filter((element) => element.getText() === name)
						.length,
					1,
					name,
				);
		}
	}
}
