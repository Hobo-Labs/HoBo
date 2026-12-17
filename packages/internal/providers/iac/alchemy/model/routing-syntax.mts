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

export function replayRegistration(
	config: ts.ObjectLiteralExpression,
	name: string,
	initial: string,
) {
	const module = config.getSourceFile();
	const domain = module.statements[0];
	const expectedImport = parse('import * as Domain from "@alchemy.run/domain";')
		.statements[0];
	ok(domain && expectedImport);
	matcher().match(expectedImport, domain);
	const view = name.endsWith("View");
	const expected = parse(
		`export class ${name} extends Domain.${view ? "View" : "Aggregate"}("${name}", $config) {}`,
	).statements[0];
	const declarations = module.statements.filter(
		(n) => ts.isClassDeclaration(n) && n.name?.text === name,
	);
	const owner = declarations[0];
	ok(expected && owner && declarations.length === 1);
	const { match, capture } = matcher();
	match(expected, owner);
	ok(capture.get("$config") === config);
	const fields = new Map<string, ts.Expression>();
	for (const item of config.properties) {
		ok(ts.isPropertyAssignment(item) && ts.isIdentifier(item.name));
		ok(!fields.has(item.name.text));
		fields.set(item.name.text, item.initializer);
	}
	strictEqual(fields.get("state")?.getText(), name + "State");
	strictEqual(fields.get("initial")?.getText(), initial);
	if (view) strictEqual(fields.get("version")?.getText(), "1");
	const references: ts.Identifier[] = [];
	function visit(n: ts.Node) {
		if (ts.isIdentifier(n) && n.text === initial) references.push(n);
		ts.forEachChild(n, visit);
	}
	visit(module);
	const binding = references[0];
	ok(
		binding &&
			ts.isVariableDeclaration(binding.parent) &&
			binding.parent.name === binding,
	);
	ok(references.length === 2 && references[1] === fields.get("initial"));
}

export function registrationMutations(source: string) {
	return [
		source.replace(
			/extends Domain\.(View|Aggregate)\("[^"]+"/,
			'extends Domain.$1("Other"',
		),
		source.replace(/initial: INITIAL_[A-Z_]+,/, "$& initial: {},"),
		source.replace(/initial: INITIAL_[A-Z_]+,/, '$& ["initial"]: {},'),
		source.replace(/initial: (INITIAL_[A-Z_]+),/, "$& extra: $1,"),
		source.replace(
			'import * as Domain from "@alchemy.run/domain";',
			'import * as Domain from "other";',
		),
	];
}
