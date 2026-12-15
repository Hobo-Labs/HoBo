import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { recordsProof } from "./record.mts";
import type { Schema } from "./schema.mts";
import { structure } from "./structure.mts";

export type RecordConstraints = {
	title: string;
	fields: string[];
	required: string[];
	ranges: Map<string, string>;
};
function disjunction(n: ts.Expression): string[] {
	if (ts.isParenthesizedExpression(n)) return disjunction(n.expression);
	if (
		ts.isBinaryExpression(n) &&
		n.operatorToken.kind === ts.SyntaxKind.BarBarToken
	)
		return [...disjunction(n.left), ...disjunction(n.right)];
	return [n.getText()];
}
function rejection(block: ts.Statement) {
	ok(
		ts.isBlock(block) &&
			(block.statements.length === 2 ||
				(block.statements.length === 3 &&
					block.statements[2]?.getText() === "break;")),
		block.getText().slice(0, 90),
	);
	const [diagnostic, exit] = block.statements;
	ok(diagnostic && /^validate\d+\.errors = \[/.test(diagnostic.getText()));
	ok(
		exit &&
			ts.isReturnStatement(exit) &&
			exit.expression?.kind === ts.SyntaxKind.FalseKeyword,
	);
}
function numeric(block: ts.Statement, field: string) {
	ok(ts.isBlock(block));
	const first = block.statements[0];
	ok(first && ts.isVariableStatement(first));
	const local = first.declarationList.declarations[0];
	ok(local && /^data\d+$/.test(local.name.getText()));
	strictEqual(local.initializer?.getText(), `data.${field}`);
	const name = local.name.getText();
	const seen = new Set<string>();
	function predicate(expr: ts.Expression) {
		const term = expr
			.getText()
			.replaceAll(new RegExp(`\\b${name}\\b`, "g"), "x");
		if (term === '(typeof x == "number") && (isFinite(x))') return "number";
		if (
			term ===
			'!(((typeof x == "number") && (!(x % 1) && !isNaN(x))) && (isFinite(x)))'
		)
			return "(not (and number (is_int x)))";
		if (
			(term.startsWith("errors === ") && seen.has(term.slice(11))) ||
			(term.startsWith("valid") && seen.has(term))
		)
			return "true";
		const match = /^x (>=|<=|>|<) (\d+) \|\| isNaN\(x\)$/.exec(term);
		ok(match, term);
		return `(${match[1]} x ${match[2]})`;
	}
	function branch(s: ts.Statement): string {
		if (ts.isBlock(s)) {
			if (s.statements.some(ts.isReturnStatement)) {
				rejection(s);
				return "false";
			}
			return `(and true ${s.statements.map(branch).join(" ")})`;
		}
		if (ts.isVariableStatement(s)) {
			if (s === first) return "true";
			for (const d of s.declarationList.declarations) {
				const id = d.name.getText(),
					value = d.initializer?.getText();
				if (/^_errs\d+$/.test(id)) {
					strictEqual(value, "errors");
					seen.add(id);
				} else {
					const test = /^(_errs\d+) === errors$/.exec(value ?? "");
					ok(
						/^valid\d+$/.test(id) && test?.[1] && seen.has(test[1]),
						s.getText(),
					);
					seen.add(id);
				}
			}
			return "true";
		}
		ok(ts.isIfStatement(s), s.getText());
		return `(ite ${predicate(s.expression)} ${branch(s.thenStatement)} ${s.elseStatement ? branch(s.elseStatement) : "true"})`;
	}
	return branch(block);
}
export function verifyBranches(
	tree: ts.SourceFile,
	records: Map<string, RecordConstraints>,
	inventory: Map<string, Schema>,
) {
	const graph = structure(tree, inventory);
	const acceptance = recordsProof(inventory);
	const pending = new Set(records.keys());
	const constraints: string[] = [];
	let count = 0;
	for (const fn of tree.statements) {
		if (!ts.isFunctionDeclaration(fn) || !fn.body) continue;
		const fields = new Map<string, ts.Statement>();
		let required: string[] | undefined;
		let keys: string[] | undefined;
		function walk(n: ts.Node) {
			if (ts.isIfStatement(n)) {
				const text = n.expression.getText();
				const match = /^data\.(\w+) !== undefined$/.exec(text);
				if (match?.[1]) {
					ok(!fields.has(match[1]));
					fields.set(match[1], n.thenStatement);
				}
				if (text.includes("missing0 = ")) {
					ok(!required);
					required = disjunction(n.expression).map((term) => {
						const m =
							/^\(data\.(\w+) === undefined\) && \(missing0 = "(\w+)"\)$/.exec(
								term,
							);
						ok(m?.[1] && m[1] === m[2], term);
						return m[1];
					});
					rejection(n.thenStatement);
				}
				if (text.startsWith("!") && text.includes("key0")) {
					ok(!keys && ts.isPrefixUnaryExpression(n.expression));
					const ref =
						/^!\(func\d+\.call\((schema\d+)\.properties, key0\)\)$/.exec(text);
					if (ref?.[1]) {
						const constraintsForKey = records.get(ref[1]);
						ok(constraintsForKey);
						keys = constraintsForKey.fields;
					} else
						keys = disjunction(n.expression.operand).map((term) => {
							const m = /^key0 === "(\w+)"$/.exec(term);
							ok(m?.[1], term);
							return m[1];
						});
					rejection(n.thenStatement);
				}
			}
			ts.forEachChild(n, walk);
		}
		walk(fn.body);
		if (!fields.size && !keys && !required) continue;
		ok(keys);
		const sorted = [...fields.keys()].sort();
		deepStrictEqual([...keys].sort(), sorted);
		const matches = [...records].filter(
			([, r]) => r.fields.join(",") === sorted.join(","),
		);
		strictEqual(matches.length, 1, sorted.join(","));
		const entry = matches[0];
		ok(entry);
		const [key, record] = entry;
		pending.delete(key);
		graph.record(fn, record.title, fields);
		acceptance.record(record.title, [...fields.keys()], required ?? []);
		deepStrictEqual((required ?? []).sort(), record.required);
		for (const [field, spec] of record.ranges) {
			const block = fields.get(field);
			ok(block);
			const term = numeric(block, field);
			constraints.push(`(push)(assert (distinct ${term} (and number ${spec})))(check-sat)(pop)
 (push)(assert (and number ${spec} ${term}))(check-sat)(pop)
 (push)(assert (and (not number) (not ${term})))(check-sat)(pop)`);
		}
		count++;
	}
	strictEqual(pending.size, 0);
	graph.finish();
	acceptance.finish();
	ok(constraints.length);
	const output = execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:45"], {
		input: [
			"(declare-const number Bool)(declare-const x Real)",
			...constraints,
		].join("\n"),
		encoding: "utf8",
	});
	strictEqual(
		output.trim(),
		"unsat\nsat\nsat\n".repeat(constraints.length).trim(),
	);
	console.log(
		count,
		"object branches and",
		constraints.length,
		"emitted numeric predicates checked",
	);
}
