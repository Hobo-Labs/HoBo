import { deepStrictEqual, ok } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { verifyPromotion } from "./instructions.mts";
import { read } from "./syntax.mts";

const atoms = new Map(
	Object.entries({
		"n.events[0].required": "required",
		"n.events[0].failed?.length": "failures",
		"n.events.reduce((sum,e)=>sum+e.probabilityBps,0)": "mass",
		"10000": "10000",
		"domains.has(domain)": "domainKnown",
		r: "found",
		"d.incumbent": "incumbent",
		"d.paths.some((path)=>path.id===d.incumbent)": "listed",
		"d.quorum": "(> threshold 0)",
		"d.epoch===undefined": "(not epochGiven)",
		"r.from": "source",
		at: "current",
		"members.size": "first",
		"voters.some((id)=>!members.has(id))": "missed",
		"r.healthy": "healthy",
		"newSet(ids).size": "card",
		"ids.length": "size",
		"2": "2",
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
	["||", "or"],
	[">=", ">="],
	["*", "*"],
	["<=", "<="],
	["!==", "distinct"],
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
	const membership = holes.get("$membership");
	ok(membership && ts.isBinaryExpression(membership));
	const different = emit(membership.right);
	const sets = read("AdmissionSets.smt2").replace("@different", different);
	const prefix = "unsat\nsat\nsat\nsat\n";
	deepStrictEqual(run(sets), prefix + "sat\nunsat");
	for (const [from, to] of [
		["(store scannedKeys item true)", "scannedKeys"],
		["(or present (= key item))", "present"],
		["(not (select scannedKeys item))", "true"],
		["(=> present (distinct key item))", "true"],
		["(+ newCommon (bit nowHit))", "newCommon"],
		["(+ common (bit priorHit))", "common"],
	] as const)
		deepStrictEqual(run(sets.replace(from, to)).split("\n")[0], "sat", from);
	for (const [from, to] of [
		[different, "missed"],
		[different, "(distinct population first)"],
		["(or missed (not present))", "(not present)"],
		["(store domains item true)", "domains"],
		["(bit present)", "1"],
	] as const)
		deepStrictEqual(run(sets.replace(from, to)), prefix + "sat\nsat", from);
	console.log(
		"Nested domain union and unique voter intersection preserve exact set membership",
	);
	const cases = [
		["duplicate", "(= size card)"],
		["baseline", "(and required (not failures) (= 10000 mass))"],
		["domain", "domainKnown"],
		["resource", "found"],
		["incumbent", "(=> incumbent listed)"],
		["writer", "(=> writer (and (distinct threshold 0) epochGiven))"],
		["connected", "(= current source)"],
		["minority", "(=> writer (> (* 2 threshold) population))"],
		["membership", "(=> writer (not differentMembers))"],
	] as const;
	const guards = cases.map(([key]) => {
		const node = holes.get(`$${key}`);
		ok(node, key);
		if (key !== "duplicate" && key !== "minority") holes.delete(`$${key}`);
		return emit(node);
	});
	const select = (expressions: readonly string[]) =>
		expressions.reduceRight(
			(rest, term, i) => `(ite (= index ${i + 1}) ${term} ${rest})`,
			"false",
		);
	const proof = read("NetworkAdmission.smt2").replace(
		"@allowed",
		select(cases.map(([, term]) => term)),
	);
	const query = (terms: string[]) =>
		run(proof.replace("@invalid", select(terms)));
	deepStrictEqual(query(guards), "sat\nunsat");
	for (const i of guards.keys()) {
		for (const bit of ["true", "false"]) {
			const altered = guards.slice();
			altered[i] = bit;
			deepStrictEqual(query(altered), "sat\nsat");
		}
	}
	console.log(
		"Nine compiled network rejection guards preserve first failure across arbitrary prefixes",
	);
	const premises = script.split("(push)")[0];
	ok(premises);
	const assumed = "(=> writer (> (* threshold 2) population))";
	ok(premises.includes(assumed));
	const voters =
		premises
			.replace(assumed, "true")
			.replace("(>= votes 0) (<= votes population)", "true") +
		read("VoterFold.smt2").replace(
			/@(duplicate|minority)/g,
			(_, name: string) => {
				const key = `$${name}`;
				const node = holes.get(key);
				ok(node);
				holes.delete(key);
				return emit(node);
			},
		);
	deepStrictEqual(run(voters), "unsat\nunsat\nsat\nsat");
	for (const [from, to, index] of [
		["(<= (* threshold 2) population)", "(< (* threshold 2) population)", 0],
		["(distinct card size)", "false", 0],
		["(= member otherMember)", "true", 0],
		["(or priorAnyFailure (not live))", "(not live)", 0],
		["(bit (and live peerLive))", "0", 0],
		["(or shared (and live peerLive))", "shared", 0],
		["(<= (+ a b) (+ n c))", "true", 1],
		["(>= peers threshold)", "true", 1],
	] as const)
		deepStrictEqual(
			run(voters.replace(from, to)).split("\n")[index],
			"sat",
			from,
		);
	console.log(
		"Voter uniqueness, majority admission and cross-event quorum intersection proved",
	);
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
	const baseline = guards[cases.findIndex(([name]) => name === "baseline")];
	ok(baseline);
	return baseline;
}
