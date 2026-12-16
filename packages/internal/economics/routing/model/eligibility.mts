import { deepStrictEqual, ok } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { verifyPromotion } from "./instructions.mts";
import { read } from "./syntax.mts";

const atoms = new Map(
	Object.entries({
		"r.healthy": "healthy",
		"r.domains.some((x)=>event.failed?.includes(x))": "intersects",
		index: "secondary",
		"d.writer": "writer",
		old: "incumbentExists",
		"old.hops.every((id)=>live(get(id),event))": "incumbentAlive",
		"old.hops.some((id)=>!live(get(id),event))": "(not incumbentAlive)",
		"d.lockedUntil??0": "holdUntil",
		"n.now": "now",
		"hops.every((r)=>allowed(r)&&live(r,event))": "(and regional operational)",
		"voters.every(allowed)": "votersRegional",
		votes: "votes",
		"d.quorum??0": "threshold",
		locked: "locked",
		"path.id===d.incumbent": "same",
		"voters.length": "population",
		"path.epoch??0": "epoch",
		"d.epoch??0": "oldEpoch",
		"path.lagMs??-1": "lag",
		"n.rpoMs": "rpo",
		"path.fenced===true": "fenced",
		"hops.every((r)=>live(r,event))": "operational",
		"0": "0",
	}),
);
const ops = new Map([
	["&&", "and"],
	["||", "or"],
	[">=", ">="],
	[">", ">"],
]);
function emit(n: ts.Node): string {
	const atom = atoms.get(n.getText().replaceAll(/\s+/g, ""));
	if (atom) return atom;
	if (ts.isParenthesizedExpression(n)) return emit(n.expression);
	if (
		ts.isPrefixUnaryExpression(n) &&
		n.operator === ts.SyntaxKind.ExclamationToken
	)
		return `(not ${emit(n.operand)})`;
	if (ts.isBinaryExpression(n)) {
		const op = ops.get(n.operatorToken.getText());
		ok(op, n.getText());
		return `(${op} ${emit(n.left)} ${emit(n.right)})`;
	}
	if (ts.isConditionalExpression(n))
		return `(ite ${[n.condition, n.whenTrue, n.whenFalse].map(emit).join(" ")})`;
	ok(ts.isCallExpression(n) && !n.questionDotToken, n.getText());
	if (
		n.expression.getText() === "BigInt" &&
		n.arguments.length === 1 &&
		n.arguments[0]
	)
		return emit(n.arguments[0]);
	deepStrictEqual(n.expression.getText(), "mayPromote");
	const promotion = verifyPromotion();
	deepStrictEqual(n.arguments.length, promotion.parameters.length);
	const bindings = n.arguments.map(
		(arg, i) => `(${promotion.parameters[i]} ${emit(arg)})`,
	);
	return `(let (${bindings.join(" ")}) ${promotion.definition})`;
}
export function admissionProof(
	holes: Map<string, ts.Node>,
	admission: string | undefined,
) {
	ok(admission);
	let script = read("Eligibility.smt2").replace("@admit", admission);
	for (const name of ["live", "locked", "eligible"]) {
		const node = holes.get(`$${name}`);
		ok(node);
		holes.delete(`$${name}`);
		script = script.replace(`@${name}`, emit(node));
	}
	const run = (input: string) =>
		execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
			input,
			encoding: "utf8",
		}).trim();
	deepStrictEqual(run(script), "unsat\nsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(not intersects)", "true"],
		["(not secondary)", "false"],
		["(ite same 0 holdUntil)", "holdUntil"],
		["(>= votes threshold)", "true"],
		["(fenced fenced)", "(fenced true)"],
		["(not incumbentAlive)", "false"],
	] as const)
		deepStrictEqual(run(script.replace(from, to)).split("\n")[0], "sat", from);
	console.log(
		"Compiled path eligibility, incumbent locks and writer promotion compose with admission",
	);
}
