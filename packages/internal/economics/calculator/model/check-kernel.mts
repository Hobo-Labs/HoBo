import { strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";

const laws = {
	validAt: [
		"t a b",
		"(< a b)",
		"(= result (and (<= a t) (< t b)))",
		"(and (<= a t) (<= t b))",
	],
	recent: [
		"t now span",
		"(and (<= t now) (> span 0))",
		"(= result (< (- now t) span))",
		"(<= (- now t) span)",
	],
	inBand: [
		"low high",
		"true",
		"(= result (and (>= low 0) (< high 0)))",
		"(and (>= low 0) (<= high 0))",
	],
	rebateDue: [
		"delta net",
		"true",
		"(= result (and (< delta 0) (< net 0)))",
		"(< net 0)",
	],

	ratioLess: [
		"a b c d",
		"(and (> b 0) (> d 0))",
		"(= result (< (/ a b) (/ c d)))",
		"false",
	],
	roundingOffset: [
		"r d mode",
		"(and (> d 0) (< (- d) r) (< r d) (or (= mode 0) (= mode 1) (= mode 2)))",
		`(and (or (= result 0) (= result 1) (= result (- 1)))
 (=> (= mode 0) (and (<= 0 error) (< error d)))
 (=> (= mode 1) (and (< (- d) error) (<= error 0)))
 (=> (= mode 2) (and (<= (- d) (* 2 error)) (<= (* 2 error) d)
 (=> (= (* 2 r) d) (= result 1)) (=> (= (* 2 r) (- d)) (= result (- 1))))))`,
		"0",
	],
	takeAvailable: [
		"a b",
		"true",
		"(and (<= result a) (<= result b) (or (= result a) (= result b)))",
		"a",
	],
	peakAfter: [
		"a b",
		"true",
		"(and (>= result a) (>= result b) (or (= result a) (= result b)))",
		"b",
	],
	cashFlow: [
		"a direction fx",
		"(and (>= a 0) (or (= direction 1) (= direction (- 1))) (> fx 0))",
		"(= (/ result fx) (ite (> direction 0) a (- a)))",
		"(* a fx)",
	],
	tailShare: [
		"p prefix mass",
		"(and (> p 0) (>= prefix 0) (> mass 0))",
		"(= (+ result (ite (< prefix mass) prefix mass)) (ite (< (+ prefix p) mass) (+ prefix p) mass))",
		"p",
	],
	addAligned: ["a b", "true", "(= (- result b) a)", "(- a b)"],
	subtractAligned: ["a b", "true", "(= (+ result b) a)", "(+ a b)"],
	product: [
		"a b",
		"true",
		"(and (=> (= b 0) (= result 0)) (=> (distinct b 0) (= (/ result b) a)))",
		"(+ a b)",
	],
	compareAligned: [
		"a b",
		"true",
		"(and (= (= result 0) (= a b)) (= (= result 1) (> a b)) (= (= result (- 1)) (< a b)))",
		"0",
	],
} as const;

const operators = new Map([
	["+", "+"],
	["-", "-"],
	["*", "*"],
	["<", "<"],
	[">", ">"],
	[">=", ">="],
	["<=", "<="],
	["===", "="],
	["&&", "and"],
]);
function expression(node: ts.Expression, names: string[]): string {
	const emit = (e: ts.Expression) => expression(e, names);
	if (ts.isIdentifier(node) && names.includes(node.text)) return node.text;
	if (ts.isBigIntLiteral(node) && /^[0-9]+n$/.test(node.getText()))
		return node.getText().slice(0, -1);
	if (ts.isParenthesizedExpression(node)) return emit(node.expression);
	if (
		ts.isPrefixUnaryExpression(node) &&
		node.operator === ts.SyntaxKind.MinusToken
	)
		return `(- ${emit(node.operand)})`;
	if (ts.isConditionalExpression(node))
		return `(ite ${emit(node.condition)} ${emit(node.whenTrue)} ${emit(node.whenFalse)})`;
	if (ts.isBinaryExpression(node)) {
		const op = operators.get(node.operatorToken.getText());
		if (op) return `(${op} ${emit(node.left)} ${emit(node.right)})`;
	}
	throw new Error(`unsupported kernel expression ${node.getText()}`);
}
const file = ts.createSourceFile(
	"kernel.js",
	readFileSync(new URL("../dist/kernel.js", import.meta.url), "utf8"),
	ts.ScriptTarget.ES2022,
	true,
	ts.ScriptKind.JS,
);
const remaining = new Set(Object.keys(laws));
for (const fn of file.statements) {
	if (
		!ts.isFunctionDeclaration(fn) ||
		!fn.name ||
		!fn.body ||
		fn.body.statements.length !== 1 ||
		fn.asteriskToken ||
		fn.modifiers?.some((m) => m.kind !== ts.SyntaxKind.ExportKeyword)
	)
		throw new Error("kernel requires plain functions");
	const name = fn.name.text;
	const statement = fn.body.statements[0];
	if (
		!remaining.delete(name) ||
		!statement ||
		!ts.isReturnStatement(statement) ||
		!statement.expression
	)
		throw new Error(`missing proof for ${name}`);
	const [args, domain, law, mutant] = laws[name as keyof typeof laws];
	strictEqual(fn.parameters.map((p) => p.getText()).join(" "), args);
	const parameters = args.split(" ");
	const body = expression(statement.expression, parameters);
	const obligation = (term: string) => `(push)
 (assert (not (let ((result ${term})) ${name === "roundingOffset" ? `(let ((error (- (* result d) r))) ${law})` : law})))
 (check-sat)
 (pop)`;
	const input = `(set-logic QF_NRA)
 ${parameters.map((p) => `(declare-const ${p} Real)`).join("\n")}
 (assert ${domain})
 (check-sat)
 ${obligation(body)}
 ${obligation(mutant)}`;
	strictEqual(
		execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
			input,
			encoding: "utf8",
		}).trim(),
		"sat\nunsat\nsat",
		name,
	);
}
strictEqual(remaining.size, 0, "missing compiled kernel functions");
console.log(
	Object.keys(laws).length,
	"compiled bigint kernel obligations and negative controls passed",
);
await import("./check-interpreter.mts");
