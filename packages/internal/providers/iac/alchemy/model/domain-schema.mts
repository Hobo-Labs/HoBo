import { ok, strictEqual } from "node:assert/strict";
import ts from "typescript";
export function properties(node: ts.Node | undefined) {
	ok(node && ts.isObjectLiteralExpression(node));
	const result = new Map<string, ts.Expression>();
	for (const property of node.properties) {
		ok(ts.isPropertyAssignment(property) && ts.isIdentifier(property.name));
		ok(!result.has(property.name.text));
		result.set(property.name.text, property.initializer);
	}
	return result;
}
export function contract(file: ts.SourceFile, name: string, kind: string) {
	const declarations = file.statements.filter(
		(s): s is ts.ClassDeclaration =>
			ts.isClassDeclaration(s) && s.name?.text === name,
	);
	strictEqual(declarations.length, 1);
	const declaration = declarations[0];
	ok(declaration && declaration.members.length === 0, name);
	strictEqual(declaration.modifiers?.length, 1, name);
	strictEqual(
		declaration.modifiers?.[0]?.kind,
		ts.SyntaxKind.ExportKeyword,
		name,
	);
	const heritage = declaration.heritageClauses?.[0]?.types[0];
	ok(heritage && ts.isExpressionWithTypeArguments(heritage));
	const base = heritage.expression;
	ok(base && ts.isCallExpression(base));
	strictEqual(base.expression.getText(), kind);
	ok(
		!base.questionDotToken &&
			(base.arguments.length === 2 || base.arguments.length === 3),
		name,
	);
	if (base.arguments.length === 3) {
		const metadata = properties(base.arguments[2]);
		const description = metadata.get("description");
		ok(
			metadata.size === 1 && description && ts.isStringLiteral(description),
			name,
		);
	}
	strictEqual(base.arguments[0]?.getText(), JSON.stringify(name));
	return properties(base.arguments[1]);
}
export function members(expr: ts.Expression | undefined) {
	ok(expr && ts.isArrayLiteralExpression(expr));
	return expr.elements.map((e) => e.getText());
}
export function receiptFields(node: ts.Node | undefined) {
	return new Map(
		[...properties(node)].map(([key, value]) => [key, value.getText()]),
	);
}
export function schemaValue(file: ts.SourceFile, key: string) {
	const values = file.statements.filter(
		(s): s is ts.VariableStatement =>
			ts.isVariableStatement(s) &&
			s.declarationList.declarations[0]?.name.getText() === key,
	);
	strictEqual(values.length, 1, key);
	const list = values[0]?.declarationList;
	ok(
		list && list.flags & ts.NodeFlags.Const && list.declarations.length === 1,
		key,
	);
	const expr = list.declarations[0]?.initializer;
	ok(expr && ts.isCallExpression(expr), key);
	return expr;
}
