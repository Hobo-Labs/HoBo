import { ok, strictEqual } from "node:assert/strict";
import ts from "typescript";

import { parse, replayExpression } from "./routing-syntax.mts";

export type Handler = (...args: never[]) => void;
type Definition = {
	initial: object;
	commands: readonly { tag: string; events: readonly { tag: string }[] }[];
	invariants: Readonly<Record<string, Handler>>;
	transitions: Readonly<Record<string, Handler>>;
	evolve: Readonly<Record<string, Handler>>;
	decide: Readonly<Record<string, Handler>>;
};
export async function load(path: string, name: string): Promise<Definition> {
	const module = await import(
		new URL(`${path}/${name}.aggregate.js`, import.meta.url).href
	);
	return module[name].definition;
}
export function arrow(value: Handler | undefined) {
	ok(value instanceof Function);
	const statement = parse(`const f = ${String(value)}`).statements[0];
	ok(statement && ts.isVariableStatement(statement));
	const fn = statement.declarationList.declarations[0]?.initializer;
	ok(fn && ts.isArrowFunction(fn));
	return fn;
}
export function visit(node: ts.Node, check: (node: ts.Node) => void) {
	check(node);
	ts.forEachChild(node, (child) => visit(child, check));
}
export function events(def: Definition, commands: string[]) {
	return commands.flatMap((tag) => {
		const command = def.commands.find((c) => c.tag === tag);
		ok(command, tag);
		return command.events.map((e) => e.tag);
	});
}
export function reads(def: Definition, fields: string[]) {
	for (const rule of Object.values(def.invariants)) {
		const fn = arrow(rule);
		strictEqual(fn.parameters[0]?.getText(), "state");
		visit(fn.body, (n) => {
			if (ts.isIdentifier(n) && n.text === "state") {
				ok(
					ts.isPropertyAccessExpression(n.parent) &&
						n.parent.expression === n &&
						fields.includes(n.parent.name.text),
					n.parent.getText(),
				);
			}
		});
	}
}
export function inactive(rule: Handler | undefined, exception: string) {
	const body = arrow(rule).body;
	ok(
		ts.isBinaryExpression(body) &&
			body.operatorToken.kind === ts.SyntaxKind.BarBarToken,
	);
	replayExpression(body.left, `command._tag !== "${exception}"`);
}
export function writes(object: ts.Expression) {
	ok(ts.isObjectLiteralExpression(object), object.getText());
	const fields = new Map<string, string>();
	for (const [i, p] of object.properties.entries()) {
		if (ts.isSpreadAssignment(p)) {
			strictEqual(i, 0);
			strictEqual(p.expression.getText(), "state");
			fields.set("...", "state");
		} else if (ts.isShorthandPropertyAssignment(p)) {
			ok(ts.isIdentifier(p.name));
			ok(!fields.has(p.name.text));
			fields.set(p.name.text, p.name.text);
		} else {
			ok(ts.isPropertyAssignment(p) && ts.isIdentifier(p.name));
			ok(!fields.has(p.name.text) && p.name.text !== "__proto__");
			fields.set(p.name.text, p.initializer.getText());
		}
	}
	return fields;
}
export function returned(value: Handler | undefined) {
	const fn = arrow(value);
	strictEqual(fn.parameters[0]?.getText(), "state");
	visit(fn.body, (n) => {
		if (ts.isBinaryExpression(n))
			ok(
				n.operatorToken.kind < ts.SyntaxKind.FirstAssignment ||
					n.operatorToken.kind > ts.SyntaxKind.LastAssignment,
			);
		ok(!ts.isDeleteExpression(n) && !ts.isPostfixUnaryExpression(n));
		if (ts.isCallExpression(n))
			ok(
				[
					"map",
					"filter",
					"find",
					"some",
					"min",
					"max",
					"make",
					"updateSlotStatus",
					"syncSlotsForConfig",
					"hasActiveRun",
				].includes(
					ts.isPropertyAccessExpression(n.expression)
						? n.expression.name.text
						: n.expression.getText(),
				),
				n.getText(),
			);
	});
	if (!ts.isBlock(fn.body)) return fn.body;
	const last = fn.body.statements.at(-1);
	ok(last && ts.isReturnStatement(last) && last.expression);
	for (const statement of fn.body.statements.slice(0, -1))
		ok(ts.isVariableStatement(statement));
	return last.expression;
}
export function frame(value: Handler | undefined, protectedFields: string[]) {
	const result = returned(value);
	if (result.getText() === "state") return;
	const fields = writes(
		ts.isParenthesizedExpression(result) ? result.expression : result,
	);
	ok(fields.has("..."));
	for (const field of protectedFields) ok(!fields.has(field), field);
}

export function projection(
	def: Definition,
	exports: Readonly<Record<string, Handler>>,
	prefix: string,
	rule: string,
	fields: readonly string[],
	expected: string,
) {
	const name = prefix + rule.charAt(0).toUpperCase() + rule.slice(1);
	replayExpression(
		arrow(def.invariants[rule]),
		`(state)=>${name}(${fields.map((field) => `state.${field}`).join(",")})`,
	);
	replayExpression(
		arrow(exports[name]),
		`(${fields.join(",")})=>${expected.replaceAll("state.", "")}`,
	);
}
