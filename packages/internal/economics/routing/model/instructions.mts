import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";

export const semantics = {
	plus: "(+ a b)",
	times: "(* a b)",
	peak: "(ite (< a b) b a)",
	within: "(ite (> a b) 0 1)",
	equal: "(ite (distinct a b) 0 1)",
};
function run(program: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:60"], {
		input: program,
		encoding: "utf8",
	}).trim();
}
const file = ts.createSourceFile(
	"kernel.js",
	readFileSync(new URL("../dist/kernel.js", import.meta.url), "utf8"),
	ts.ScriptTarget.ES2022,
	true,
	ts.ScriptKind.JS,
);
const operators = new Map([
	["+", "+"],
	["*", "*"],
	[">", ">"],
	["<=", "<="],
	["===", "="],
]);
function emit(node: ts.Expression): string {
	if (ts.isIdentifier(node) && ["a", "b"].includes(node.text)) return node.text;
	if (ts.isBigIntLiteral(node) && /^[01]n$/.test(node.getText()))
		return node.getText()[0] ?? "";
	if (ts.isConditionalExpression(node))
		return `(ite ${emit(node.condition)} ${emit(node.whenTrue)} ${emit(node.whenFalse)})`;
	if (ts.isBinaryExpression(node)) {
		const op = operators.get(node.operatorToken.getText());
		ok(op);
		return `(${op} ${emit(node.left)} ${emit(node.right)})`;
	}
	throw new Error(node.getText());
}
const remaining = new Map(Object.entries(semantics));
for (const fn of file.statements) {
	ok(
		ts.isFunctionDeclaration(fn) &&
			fn.name &&
			fn.body &&
			fn.body.statements.length === 1 &&
			!fn.asteriskToken &&
			fn.modifiers?.every((m) => m.kind === ts.SyntaxKind.ExportKeyword),
	);
	strictEqual(fn.parameters.map((x) => x.getText()).join(","), "a,b");
	const statement = fn.body.statements[0];
	ok(statement && ts.isReturnStatement(statement) && statement.expression);
	const name = fn.name.text,
		denotation = remaining.get(name);
	ok(denotation);
	remaining.delete(name);
	const compiled = emit(statement.expression);
	strictEqual(
		run(`(set-logic QF_NIA)
 (declare-const a Int)(declare-const b Int)
 (define-fun actual () Int ${compiled})
 (define-fun spec () Int ${denotation})
 (push)(assert (distinct actual spec))(check-sat)(pop)
 (assert (distinct (+ actual 1) spec))(check-sat)`),
		"unsat\nsat",
		name,
	);
}
strictEqual(remaining.size, 0);
const proof = readFileSync(new URL("Transition.smt2", import.meta.url), "utf8");
strictEqual(run(proof), "sat\nunsat");
for (const term of [
	"(>= lag 0) (<= lag rpo)",
	"(> (* voters 2) population)",
	"(>= now until)",
	"(> epoch oldEpoch)",
]) {
	ok(proof.includes(term));
	strictEqual(run(proof.replace(term, "true")), "sat\nsat");
}
console.log(
	"Compiled integer instructions and recovery transition obligations passed",
);
