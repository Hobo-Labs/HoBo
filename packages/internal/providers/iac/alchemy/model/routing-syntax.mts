import { ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

export const read = (path: string) =>
	readFileSync(new URL(path, import.meta.url), "utf8");
export const parse = (source: string) =>
	ts.createSourceFile(
		"compiled.js",
		source,
		ts.ScriptTarget.ES2022,
		true,
		ts.ScriptKind.JS,
	);
export function matcher() {
	const capture = new Map<string, ts.Node>();
	function match(pattern: ts.Node, node: ts.Node) {
		if (ts.isIdentifier(pattern) && pattern.text.startsWith("$")) {
			ok(!capture.has(pattern.text));
			capture.set(pattern.text, node);
			return;
		}
		strictEqual(node.kind, pattern.kind, node.getText());
		const children = node.getChildren();
		strictEqual(children.length, pattern.getChildCount(), node.getText());
		if (!children.length) strictEqual(node.getText(), pattern.getText());
		for (const [i, item] of pattern.getChildren().entries()) {
			const actual = children[i];
			ok(actual);
			match(item, actual);
		}
	}
	return { capture, match };
}
export function replayExpression(actual: ts.Expression, source: string) {
	const statement = parse(`const expected = ${source};`).statements[0];
	ok(statement && ts.isVariableStatement(statement));
	const expected = statement.declarationList.declarations[0]?.initializer;
	ok(expected);
	const { match, capture } = matcher();
	match(expected, actual);
	strictEqual(capture.size, 0);
}
export function replayConstant(
	node: ts.VariableDeclaration,
	expected: string | undefined,
) {
	const list = node.parent;
	ok(ts.isVariableDeclarationList(list) && list.flags & ts.NodeFlags.Const);
	ok(
		ts.isVariableStatement(list.parent) && ts.isSourceFile(list.parent.parent),
	);
	strictEqual(list.declarations.length, 1);
	ok(expected && node.initializer);
	replayExpression(node.initializer, expected);
}
export function translator(atoms: Map<string, string>) {
	const ops = new Map(
		Object.entries({
			"===": "=",
			"!==": "distinct",
			"<=": "<=",
			">=": ">=",
			"*": "*",
			"<": "<",
			">": ">",
			"+": "+",
			"-": "-",
			"&&": "and",
			"||": "or",
		}),
	);
	function emit(n: ts.Node): string {
		const atom = atoms.get(n.getText());
		if (atom) return atom;
		if (ts.isParenthesizedExpression(n)) return emit(n.expression);
		if (ts.isConditionalExpression(n))
			return `(ite ${[n.condition, n.whenTrue, n.whenFalse].map(emit).join(" ")})`;
		if (
			ts.isPrefixUnaryExpression(n) &&
			n.operator === ts.SyntaxKind.ExclamationToken
		)
			return `(not ${emit(n.operand)})`;
		ok(ts.isBinaryExpression(n));
		const op = ops.get(n.operatorToken.getText());
		ok(op);
		return `(${op} ${emit(n.left)} ${emit(n.right)})`;
	}
	return emit;
}
