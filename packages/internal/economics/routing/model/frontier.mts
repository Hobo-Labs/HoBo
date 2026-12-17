import "./route-traversal.mts";
import { deepStrictEqual, ok } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import type ts from "typescript";
import { defs, semantics } from "./instructions.mts";
import { bind, parse, read } from "./syntax.mts";

const file = parse(read("../dist/solver.js"));
const holes = new Map<string, ts.Node>();
const grammar =
	parse(`function covers(x,y){return dominates(...x.values,...y.values);}
export function route(network){
const m=compile(network);
if($staleGate)return {status:"unknown",stale:m.stale};
const frontier=[];const rejected=new Tape();let visits=0n;
let size=1n;
for(const width of m.p.widths) if(size<=BigInt(m.limit))size*=BigInt(width);
const result=searchConfigurations(m.limit,(choose)=>{
let rank=0n;
const choices=[];
let slot=0n;
for(const width of m.p.widths){
const digit=choose(width);
rank=appendDigit(rank,BigInt(width),BigInt(digit));if(digit>0)choices.push({slot:String(slot),digit});
slot++;
}
if(rank!==visits++)throw new Error("nonconsecutive search");
const read=evaluate(m.p.code,choices);
if($invalid){
for(const check of m.checks)if($failed && !check.reported){check.reported=true;rejected.push(check.rule);}
return undefined;
}
const candidate={score:read(m.scores[m.objective]),choices,values:[read(m.scores.cost),read(m.scores.latency),read(m.scores.risk),],};
if(!frontier.some((f)=>$skip)){
for(let i=frontier.length-1;i>=0;i--){
const other=frontier[i];
if(other&&$remove)frontier.splice(i,1);
}
frontier.push(candidate);
}
return {cost:candidate.score,value:candidate};
});
const best=frontier.reduce((prior,v)=>(!prior||$better?$take:$keep),undefined);
const verdict=outcome(visits,size,!!best);
if(visits!==(size<BigInt(m.limit)?size:BigInt(m.limit))||
(result.status==="incomplete")!==verdict<2n)throw new Error("inconsistent solver coverage");
if(!best)return {status:verdict===$empty?"infeasible":"unknown",rejected:rejected.receipt(),};
return {status:verdict===$success?"optimal":"feasible",plan:project(m,best.choices),frontier:frontier.map((c)=>project(m,c.choices)),};
}`);
const imports = parse(
	`import { formatDecimal, searchConfigurations, } from "@hobo/economics-calculator";import {compile} from "./compile.js";import {evaluate} from "./program.js";import {appendDigit,dominates,outcome} from "./search.js";import {Tape} from "./tape.js";`,
);
for (const [i, s] of imports.statements.entries()) {
	const node = file.statements[i];
	ok(node);
	bind(s, node, holes);
}
const routeStatements = file.statements.slice(6);
deepStrictEqual(routeStatements.length, grammar.statements.length);
for (const [i, s] of grammar.statements.entries()) {
	const node = routeStatements[i];
	ok(node);
	bind(s, node, holes);
}
function lookup(name: string, table: Record<string, string>) {
	const expr = holes.get(`$${name}`);
	ok(expr);
	const key = expr.getText().replaceAll(/\s+/g, "");
	ok(Object.hasOwn(table, key), key);
	return table[key];
}
export const staleGate = lookup("staleGate", {
	"m.stale.length": "(distinct emitted 0)",
	"!m.stale.length": "(= emitted 0)",
});
const skip = lookup("skip", {
	"covers(f,candidate)": "(le f y)",
	"covers(candidate,f)": "(le y f)",
});
const remove = lookup("remove", {
	"covers(candidate,other)": "(le y f)",
	"covers(other,candidate)": "(le f y)",
});
const better = lookup("better", {
	"v.score<prior.score": "(< next prior)",
	"v.score>prior.score": "(> next prior)",
	"v.score<=prior.score": "(<= next prior)",
});
const score = { v: "next", prior: "prior" };
const identity = { v: "true", prior: "false" };
const verdict = { "0n": "0", "1n": "1", "2n": "2", "3n": "3" };
const lines = [
	defs.join("\n"),
	`
(define-fun skip ((f Point)(y Point)) Bool ${skip})
(define-fun removePoint ((y Point)(f Point)) Bool ${remove})
(define-fun replaceBest ((next Int)(prior Int)) Bool (ite ${better} ${lookup("take", identity)} ${lookup("keep", identity)}))
(define-fun pick ((next Int)(prior Int)) Int (ite ${better} ${lookup("take", score)} ${lookup("keep", score)}))
(define-fun emptyCode () Int ${lookup("empty", verdict)})
(define-fun successCode () Int ${lookup("success", verdict)})`,
];
const script = read("Frontier.smt2")
	.replace("; operations", lines[0] ?? "")
	.replace("; selection", lines[1] ?? "");
const run = (body: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:60"], {
		input: body,
		encoding: "utf8",
	}).trim();
deepStrictEqual(run(script), "sat\nunsat");
for (const [from, to] of [
	[skip, "false"],
	[remove, "true"],
	[better, "false"],
	["(= emptyCode 2)", "false"],
	["(= successCode 3)", "false"],
] as const) {
	ok(from);
	deepStrictEqual(run(script.replace(from, to)), "sat\nsat");
}
console.log(
	"Frontier insertion, reverse removal, earliest minimum and completeness proved with mutation controls",
);

const globalProof =
	script.slice(0, script.indexOf("(check-sat)")) + read("Optimality.smt2");
deepStrictEqual(run(globalProof), "sat\nunsat\nsat\nunsat\nsat\nsat\nsat");
for (const condition of [
	"(le f rival) (<= (value chosen) (value f))",
	"(feasible bestRank visits)))",
]) {
	const weakened = globalProof.replace(
		condition,
		condition.endsWith(")))") ? "true))" : "true",
	);
	deepStrictEqual(run(weakened), "sat\nunsat\nsat\nsat\nsat\nsat\nsat");
}
console.log(
	"Arbitrary-rank optimality and infeasibility checks passed, including a cheaper unvisited witness",
);
const rankProof = read("Rank.smt2").replace("; operations", defs.join("\n"));
deepStrictEqual(run(rankProof), "sat\nunsat\nunsat");
deepStrictEqual(
	run(
		rankProof.replace("(appendDigit prefix width digit)", "(* prefix width)"),
	),
	"sat\nsat\nunsat",
);
deepStrictEqual(
	run(rankProof.replace("(mod rank width)", "0")),
	"sat\nunsat\nsat",
);
console.log("Mixed radix bijection and lexicographic order proved");
const sections = globalProof.split("; postcondition");
deepStrictEqual(sections.length, 2);
const assumptions = sections[0];
ok(assumptions);
export const solverContext = assumptions.replaceAll("(check-sat)", "");
deepStrictEqual(
	run(
		solverContext +
			`
(push)(assert (= answer successCode))(check-sat)(pop)
(push)(assert (= answer emptyCode))(check-sat)(pop)
(push)(assert (and found (< visits exact)))(check-sat)(pop)
(push)(assert (and (not found) (< visits exact)))(check-sat)(pop)`,
	),
	"sat\nsat\nsat\nsat",
);
const prefix = globalProof.slice(0, globalProof.indexOf("(check-sat)"));
const witnessProof = read("Witness.smt2");
const insertion = prefix + witnessProof;
deepStrictEqual(
	run(insertion),
	"unsat\nsat\nunsat\nsat\nsat\nsat\nunsat\nunsat",
);
for (const [original, faulty] of [
	["(ite (removed witness) k witness)", "witness"],
	["(ite blocked blocker k)", "k"],
	["(<= w r)", "true"],
	["(noBlockerAt witness)", "true"],
	["(and (select valid k) (not blocked))", "(not blocked)"],
	["(not (removed r))", "true"],
	["(not (skip (pointAt r) candidate))", "true"],
] as const)
	deepStrictEqual(
		run(insertion.replace(original, faulty)).split("\n")[2],
		"sat",
		original,
	);
console.log(
	"Arbitrary-prefix frontier soundness, witness preservation and incomparability proved",
);
for (const [original, faulty] of [
	["(or seen (matchAt pos))", "seen"],
	["(ite seen hit pos)", "pos"],
	["(removed pos)", "(removed (+ pos 1))"],
] as const)
	deepStrictEqual(
		run(insertion.replace(original, faulty)).split("\n")[6],
		"sat",
		original,
	);
const requirements = assumptions.split("; invariant");
deepStrictEqual(requirements.length, 2);
const block = requirements[1]?.trim();
ok(block);
const clauses = block.split(/\n(?=\(assert )/).map((line) => {
	ok(line.startsWith("(assert ") && line.endsWith(")"));
	return line.slice(8, -1);
});
deepStrictEqual(clauses.length, 2);
const reduction =
	insertion +
	read("Reduction.smt2").replace("; obligations", clauses.join("\n"));
deepStrictEqual(run(reduction).split("\n").slice(8), [
	"unsat",
	"sat",
	"unsat",
	"sat",
	"unsat",
	"sat",
	"sat",
]);
for (const [original, faulty, index] of [
	["(ite win k bestRank)", "bestRank", 2],
	[
		"(replaceBest (value candidate) (value chosen))",
		"(<= (value candidate) (value chosen))",
		2,
	],
	["(represented rank visits witness)", "true", 4],
	["(soundAt bestRank visits)", "true", 4],
	["(minimumAt visits found bestRank witness)", "true", 4],
	["(= f (pointAt witness))", "true", 4],
] as const)
	deepStrictEqual(
		run(reduction.replace(original, faulty)).split("\n")[8 + index],
		"sat",
		original,
	);
console.log(
	"Earliest frontier minimum entails both exported optimality premises",
);
const rejection = read("Rejection.smt2")
	.replace(
		"@invalid",
		String(
			lookup("invalid", {
				"!read(m.valid)": "(not valid)",
				"read(m.valid)": "valid",
			}),
		),
	)
	.replace(
		"@failed",
		String(
			lookup("failed", {
				"!read(check.term)": "(not passed)",
				"read(check.term)": "passed",
			}),
		),
	);
deepStrictEqual(run(rejection), "unsat\nsat\nunsat\nsat\nsat");
for (const [from, to] of [
	["(and (not valid) (not passed))", "(not passed)"],
	["(and failed (not (reported label)))", "failed"],
	["(store first label cursor)", "(store first probe cursor)"],
] as const)
	deepStrictEqual(run(rejection.replace(from, to)).split("\n")[2], "sat");
console.log(
	"Emitted rejection guards preserve first occurrence and ordered diagnostics",
);
const counts = rejection.split("(push)")[0] + read("RejectionCount.smt2");
deepStrictEqual(run(counts), "unsat\nunsat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to, index] of [
	["(< label n)", "(<= label n)", 0],
	["(reported cut)", "(reported label)", 1],
	["(select next cut)", "(select first cut)", 1],
	["(store first label cursor)", "(store first probe cursor)", 1],
	["(+ before (bit append))", "(+ before (bit failed))", 2],
	["(+ before (bit append))", "before", 2],
] as const)
	deepStrictEqual(
		run(counts.replace(from, to)).split("\n")[index],
		"sat",
		from,
	);
console.log(
	"Reported check count equals diagnostic tape length at every scan step",
);
const diagnostic =
	rejection.split("(push)")[0]?.replace("QF_AUFLIA", "QF_AUFNIA") +
	read("RejectionWitness.smt2").replace("@times", semantics.times);
deepStrictEqual(
	run(diagnostic),
	"unsat\nunsat\nunsat\nsat\nsat\nsat\nsat\nsat",
);
for (const [from, to, index] of [
	["(evidence 1 false", "(evidence 0 false", 0],
	["(* a b)", "(+ a b)", 1],
	["(or seen failed)", "(or seen append)", 1],
	["(or seen failed)", "failed", 1],
	["(ite seen witness label)", "label", 1],
	["(ite seen witness label)", "witness", 1],
	["(select terms label)", "(select terms probe)", 1],
	["(distinct term 0)", "(= term 0)", 1],
	["(distinct product 0)", "(= product 0)", 2],
] as const)
	deepStrictEqual(
		run(diagnostic.replace(from, to)).split("\n")[index],
		"sat",
		from,
	);
console.log(
	"Every invalid candidate has a reported failing check, including repeats",
);
const positions = rejection.split("(push)")[0] + read("RejectionIndex.smt2");
deepStrictEqual(run(positions), "unsat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(store slot n label)", "(store slot n probe)"],
	["(store rank label n)", "(store rank label (+ n 1))"],
	[
		"(store receipt n (select rules label))",
		"(store receipt n (select rules probe))",
	],
	["(store receipt n", "(store receipt 0"],
	["(ite append (+ n 1) n)", "(ite failed (+ n 1) n)"],
	["(store first label cursor)", "(store first label 0)"],
	["(and failed (not (reported label)))", "failed"],
] as const)
	deepStrictEqual(run(positions.replace(from, to)).split("\n")[1], "sat", from);
console.log(
	"Reported slots and diagnostic receipt positions are inverse in first-failure order",
);
const pareto =
	prefix +
	read("Witness.smt2").split("(push)")[0] +
	read("Reduction.smt2").split("(push)")[0] +
	read("Pareto.smt2");
deepStrictEqual(run(pareto), "sat\nunsat\nsat\nsat\nsat\nsat");
for (const premise of [
	"(represented rank visits witness)",
	"(soundAt witness visits)",
	"(soundAt bestRank visits)",
	"(soundAt i visits)",
	"(incomparable witness bestRank)",
	"(incomparable witness i)",
	"(minimumAt visits found bestRank witness)",
	"(minimumAt visits found bestRank rank)",
	"(<= w r)",
])
	deepStrictEqual(
		run(pareto.replace(premise, "true")).split("\n")[1],
		"sat",
		premise,
	);
console.log(
	"Every discarded feasible rank has a surviving dominator or earlier equal, and the first minimum on the frontier wins",
);

const sparse = read("SparseDigits.smt2");
function checkSparse(input: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input,
		encoding: "utf8",
	}).trim();
}
deepStrictEqual(checkSparse(sparse), "sat\nunsat\nsat");
for (const [from, to] of [
	["(> digit 0)", "(> digit 1)"],
	["(store digits slot digit)", "(store digits (+ slot 1) digit)"],
	["(ite stored 1 0)", "1"],
	["(* size width)", "size"],
	["(+ (* rank width) digit)", "(* rank width)"],
] as const)
	deepStrictEqual(
		checkSparse(sparse.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
console.log(
	"Sparse assignments recover every digit and use at most one entry per unit of visited rank",
);
const routeLimit = read("../data-models/routing.cue").match(
	/^\s*limit:\s+uint32 & >0 & <=([0-9]+)$/m,
)?.[1];
ok(routeLimit && BigInt(routeLimit) <= 4294967295n);
const packed =
	prefix +
	read("Witness.smt2").split("(push)")[0] +
	read("FrontierOrder.smt2").replaceAll("@limit", routeLimit);
deepStrictEqual(run(packed), "unsat\nsat\nsat\nunsat\nsat\nsat");
for (const [from, to, index] of [
	["(> s cursor)", "(< s cursor)", 0],
	["(>= s cursor)", "(> s cursor)", 0],
	["(<= slot cursor)", "(< slot cursor)", 0],
	["(= firstSlot cursor)", "true", 0],
	["(removePoint candidate (pointAt row))", "false", 0],
	["(+ compacted 1)", "compacted", 3],
	["(and insertCandidate (= r k))", "false", 3],
] as const)
	deepStrictEqual(
		run(packed.replace(from, to)).split("\n")[index],
		"sat",
		from,
	);
console.log(
	"Reverse splicing preserves the order of surviving ranks, their membership and the next scan position",
);
const dense =
	prefix +
	read("Witness.smt2").split("(push)")[0] +
	read("Reduction.smt2").split("(push)")[0] +
	read("DenseMinimum.smt2").replace("@first", String(lookup("take", identity)));
deepStrictEqual(run(dense), "unsat\nunsat\nsat\nsat\nsat\nunsat\nsat\nsat");
for (const [from, to, index] of [
	[
		"(replaceBest (price row) (price bestRank)) true",
		"(replaceBest (price row) (price bestRank)) false",
		1,
	],
	[
		"(replaceBest (price row) (price bestRank))",
		"(<= (price row) (price bestRank))",
		1,
	],
	["(= (slot row) cursor)", "true", 1],
	["(= (= (slot rank) cursor) (= rank row))", "true", 1],
	["(=> found (< bestRank row))", "true", 1],
	["(packedAt rank)", "true", 5],
	["(packedAt bestRank)", "true", 5],
	["(assert (= cursor total))", "", 5],
] as const)
	deepStrictEqual(run(dense.replace(from, to)).split("\n")[index], "sat", from);
console.log(
	"Dense frontier reduction yields the earliest minimum over surviving search ranks",
);
const some =
	prefix +
	witnessProof.split("(push)")[0] +
	witnessProof.slice(
		witnessProof.indexOf("(define-fun matchAt"),
		witnessProof.indexOf("(define-fun suffix"),
	) +
	read("DenseBlocker.smt2");
deepStrictEqual(run(some), "unsat\nunsat\nsat\nsat\nsat\nunsat\nsat\nsat");
for (const [from, to, index] of [
	["(skip (pointAt row) candidate)", "(skip candidate (pointAt row))", 1],
	["(member row)", "true", 1],
	["(soundAt row k)", "true", 1],
	["(= (= (slot i) cursor) (= i row))", "true", 1],
	["(assert (clear cursor))", "", 1],
	["(clear (+ cursor 1))", "(clear (+ cursor 2))", 1],
	["(- total 1)", "total", 5],
	["(assert (= cursor total))", "", 5],
] as const)
	deepStrictEqual(run(some.replace(from, to)).split("\n")[index], "sat", from);
console.log(
	"The first dense blocker or exhaustion supplies the sparse frontier scan invariant",
);

const calculatorWinner = read(
	"../../calculator/model/ConfigurationWinner.smt2",
);
const bestAt = calculatorWinner.slice(
	calculatorWinner.indexOf("(define-fun bestAt"),
	calculatorWinner.indexOf("(define-fun publish"),
);
ok(bestAt.startsWith("(define-fun bestAt ((n Int)"));
const routingPrefix = pareto.split("(check-sat)")[0];
ok(routingPrefix?.includes("(minimumAt visits found bestRank rank)"));
const predicates = routingPrefix.split(/\n(?=\()/);
const second = [
	"feasible",
	"member",
	"soundAt",
	"represented",
	"incomparable",
	"minimumAt",
]
	.map((name) => {
		const matches = predicates.filter((form) =>
			form.startsWith(`(define-fun ${name} `),
		);
		deepStrictEqual(matches.length, 1, name);
		return matches[0];
	})
	.join("\n")
	.replaceAll(/\bvalid\b/g, "surviving")
	.replaceAll(/\bfrontier\b/g, "remainingFrontier")
	.replaceAll(/\bfeasible\b/g, "afterFeasible")
	.replaceAll(/\bmember\b/g, "afterMember")
	.replace("soundAt", "afterSound")
	.replace("represented", "afterRepresented")
	.replace("incomparable", "afterIncomparable")
	.replace("minimumAt", "afterMinimum");
const ties =
	routingPrefix + read("SurvivingWinner.smt2").replace("@predicates", second);
deepStrictEqual(run(ties), "unsat\nsat\nsat\nsat\nsat");
for (const premise of [
	"(afterFeasible bestRank visits)",
	"(afterRepresented bestRank visits representativeAfter)",
	"(afterSound representativeAfter visits)",
	"(afterMinimum visits afterFound rank bestRank)",
	"(=> (afterFeasible rank visits) (feasible rank visits))",
	"(=> (afterFeasible representativeAfter visits) (feasible representativeAfter visits))",
	"(represented representativeAfter visits j)",
	"(incomparable j bestRank)",
	"(=> (afterFeasible witness visits) (afterRepresented witness visits i))",
	"(afterIncomparable i rank)",
	"(minimumAt visits found bestRank rank)",
]) {
	const mutation = ties.replace(`(assert ${premise})`, "(assert true)");
	ok(mutation !== ties, premise);
	deepStrictEqual(run(mutation).split("\n")[0], "sat", premise);
}
console.log(
	"A surviving minimum changes rank only when an earlier tied plan loses a strict dominator",
);
const agreement =
	routingPrefix +
	read("WinnerAgreement.smt2").replace(
		"@bestAt",
		bestAt.replace("bestAt (", "bestAt ((rival Int)"),
	);
deepStrictEqual(run(agreement), "unsat" + "\nsat".repeat(6));
for (const [from, to] of [
	["(<= rank rival)", "true"],
	["(= data (payload rank))", "true"],
	["(= amount (price rank))", "true"],
	["(represented rank visits witness)", "true"],
	["(soundAt bestRank visits)", "true"],
	["(minimumAt visits found bestRank witness)", "true"],
	["(minimumAt visits found bestRank rank)", "true"],
	["(and hasMinimum (= visits exact))", "hasMinimum"],
	["(value (pointAt r))", "0"],
] as const) {
	ok(agreement.includes(from), from);
	deepStrictEqual(run(agreement.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Calculator and frontier minima agree in value and differ in rank exactly when the first minimum is dominated",
);
