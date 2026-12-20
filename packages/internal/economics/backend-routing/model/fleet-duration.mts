import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { bind, parse } from "@hobo/economics-calculator/model/bind";
import ts from "typescript";

const read = (file: string) =>
	readFileSync(new URL(file, import.meta.url), "utf8");
const tree = parse(read("../dist/policy.js"));
const holes = new Map<string, ts.Node>();
for (const pattern of parse(`
function compareDuration(a,b){return $compare;}
function reportDuration(a){return $report ? Number(a) : undefined;}
function span(a){const count=$round;return String(count)+(a < 120000n ? "s":"m");}
`).statements) {
	ok(ts.isFunctionDeclaration(pattern));
	const rows = tree.statements.filter(
		(row) =>
			ts.isFunctionDeclaration(row) && row.name?.text === pattern.name?.text,
	);
	const actual = rows[0];
	ok(rows.length === 1 && actual, pattern.getText());
	bind(parse(pattern.getText()), parse(actual.getText()), holes);
}
const ops = new Map(
	Object.entries({
		"===": "=",
		"<": "<",
		">": ">",
		"<=": "<=",
		">=": ">=",
		"&&": "and",
		"+": "+",
		"/": "div",
	}),
);
function emit(n: ts.Node): string {
	if (ts.isParenthesizedExpression(n)) return emit(n.expression);
	if (n.getText() === "BigInt(Number.MAX_SAFE_INTEGER)") return "maxInt";
	if (ts.isIdentifier(n) && ["a", "b"].includes(n.text)) return n.text;
	if (ts.isBigIntLiteral(n) || ts.isNumericLiteral(n))
		return BigInt(n.getText().replaceAll("_", "").replace(/n$/, "")).toString();
	if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.MinusToken)
		return `(- ${emit(n.operand)})`;
	if (ts.isConditionalExpression(n))
		return `(ite ${emit(n.condition)} ${emit(n.whenTrue)} ${emit(n.whenFalse)})`;
	ok(ts.isBinaryExpression(n), n.getText());
	const op = ops.get(n.operatorToken.getText());
	ok(op);
	return `(${op} ${emit(n.left)} ${emit(n.right)})`;
}
const input = read("FleetDuration.smt2").replace(
	/@(\w+)/g,
	(_, name: string) => {
		const key = "$" + name;
		const node = holes.get(key);
		ok(node);
		holes.delete(key);
		return emit(node);
	},
);
strictEqual(holes.size, 0);
const solve = (body: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input: body,
		encoding: "utf8",
	}).trim();
strictEqual(solve(input), "unsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(= a b)", "false"],
	["(< a 0)", "false"],
	["(> a b)", "(< a b)"],
	["(<= a maxInt)", "true"],
	["(+ a 500)", "a"],
	["(+ a 30000)", "a"],
] as const) {
	ok(input.includes(from), from);
	strictEqual(solve(input.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Unbounded exhaustion times rank after unlimited headroom and report only exact safe milliseconds",
);
