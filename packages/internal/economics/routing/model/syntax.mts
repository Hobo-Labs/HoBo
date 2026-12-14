import { ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
export const read = (name: string) =>
	readFileSync(new URL(name, import.meta.url), "utf8");
export const parse = (body: string) =>
	ts.createSourceFile(
		"program.js",
		body,
		ts.ScriptTarget.ES2022,
		true,
		ts.ScriptKind.JS,
	);
export function bind(
	grammar: ts.Node,
	implementation: ts.Node,
	holes: Map<string, ts.Node>,
) {
	if (ts.isIdentifier(grammar) && grammar.text.startsWith("$")) {
		ok(!holes.has(grammar.text));
		holes.set(grammar.text, implementation);
		return;
	}
	strictEqual(implementation.kind, grammar.kind, implementation.getText());
	const children = implementation.getChildren();
	const pattern = grammar.getChildren();
	strictEqual(children.length, pattern.length);
	if (!children.length)
		strictEqual(implementation.getText(), grammar.getText());
	for (const [i, part] of pattern.entries()) {
		const child = children[i];
		ok(child);
		bind(part, child, holes);
	}
}
