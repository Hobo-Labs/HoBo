import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "./bind.mts";
import {
	earlierPair,
	frontierRow,
	tailPortion,
	tailThreshold,
} from "./verify-commercial.mts";

const implementation = readFileSync(
	new URL("verify-commercial.mts", import.meta.url),
	"utf8",
);
const fields = [
	"worst",
	"expected",
	"breach",
	"tail",
	"percentile",
	"units",
	"unit",
	"mass",
];
function verifyProjection(code: string) {
	const source = parse(
		ts.transpileModule(code, {
			compilerOptions: {
				target: ts.ScriptTarget.ESNext,
				module: ts.ModuleKind.ESNext,
			},
		}).outputText,
	);
	const replay = source.statements.find(
		(n) => ts.isFunctionDeclaration(n) && n.name?.text === "exact",
	);
	const replayPattern = parse(`function exact(p,r,item){
return scores(p,r,item.outcomes.map((o)=>({
cash:decimal(o.cash),units:decimal(o.units),exposure:decimal(o.exposure),weight:decimal(o.probabilityBps),
})));
}`).statements[0];
	ok(replay && replayPattern);
	bind(replayPattern, replay, new Map());
	const projection = source.statements.find(
		(n) => ts.isFunctionDeclaration(n) && n.name?.text === "frontierVector",
	);
	const expected = parse(`function frontierVector(p,vectors,slot){
 function field(key){
 const chosen=p.fresh("Real");
 for(const [index,row] of vectors.entries())p.requireTerm(frontierRow(slot,String(index),chosen,row[key]));
 return chosen;
 }
 return {${fields.map((key) => `${key}:field("${key}"),`).join("")}};
 }`).statements[0];
	ok(projection && expected);
	bind(expected, projection, new Map());
	const certificate = source.statements.find(
		(n) => ts.isFunctionDeclaration(n) && n.name?.text === "certifyCommercial",
	);
	ok(certificate && ts.isFunctionDeclaration(certificate) && certificate.body);
	const statements = certificate.body.statements;
	const admission = parse(`
const r=parseCommercialRequest(input);
let actual;
try{actual=optimizeCommercialPlan(r);}
catch(error){
if(supplied!==undefined||!(error instanceof Error))throw error;
const detail=error instanceof RangeError&&error.cause!==undefined?{detail:error.cause}:{};
if(searchError(error,r)){
const admission=certifyAdmission(r);
const {visits,checks}=replayVisits(r,error);
return {checks:admission+checks+certifyMeters(r).checks,report:{status:"rejected",reason:error.message,...detail,visits,},};
}
if(!(error instanceof RangeError))throw error;
const checks=certifyAdmission(r,error.message,error.cause);
return {checks,report:{status:"rejected",reason:error.message,...detail,visits:0,},};
}
const report=supplied??actual;
ok(Number.isSafeInteger(report.visits)&&report.visits>0&&report.visits<=r.limit,"search visits outside declared bounds");
const meters=certifyMeters(r);
const admission=certifyAdmission(r);
const replay=verifyVisits(r,report);
let checks=admission+replay.checks+meters.checks;
strictEqual(actual.visits,report.visits);
strictEqual(actual.status,report.status);
function certified(){if(supplied!==undefined)deepStrictEqual(supplied,actual);return {checks,report};}
if(report.status==="incomplete")return certified();
ok(report.status==="optimal"||report.status==="infeasible");
if(report.status==="optimal"){
strictEqual(report.currency,r.currency);
strictEqual(report.comparisons.length,r.plans.length);
for(const item of [report.choice,...report.frontier])ok(r.plans.some((plan)=>plan.id===item.plan));
}
`);
	const finish = parse(`
if(report.status==="optimal"){
deepStrictEqual(report.choice,report.comparisons.find((x)=>x.plan===report.choice.plan),"choice differs from plan winner");
}
replay.confirm(report);
return certified();`);
	const start = admission.statements.length;
	strictEqual(statements.length, start + 2 + finish.statements.length);
	const block = (nodes: readonly ts.Statement[]) =>
		parse(nodes.map((n) => n.getText()).join("\n"));
	bind(admission, block(statements.slice(0, start)), new Map());
	bind(finish, block(statements.slice(start + 2)), new Map());
	const plans = statements[start];
	const scope = parse(
		[
			"for(const [i,plan] of r.plans.entries()){",
			"const p=problem();",
			"const outcomes=r.scenarios.map((s)=>scenario(p,r,plan,s,meters.readings.get(s)));",
			"const a=scores(p,r,outcomes);",
			"p.requireTerm(`(<= ${a.breach} ${decimal(r.breachBps??0)})`);",
			'if(r.objective==="unit") p.requireTerm(`(> ${a.units} 0)`);',
			'const best=report.status==="optimal"?report.comparisons[i]:undefined;',
			'if(report.status==="optimal")strictEqual(best?.plan,plan.id);',
			'if(!best||"status" in best)p.check("infeasible plan","true","unsat");',
			'if(report.status==="optimal"){',
			'for(const item of [report.choice,...report.frontier,...(best&&!("status" in best)?[best]:[]),]){',
			"if(item.plan!==plan.id)continue;",
			"strictEqual(item.outcomes.length,outcomes.length);const risk=item.risk;",
			'p.check("ledger and risk witness",all(',
			'item.outcomes.map((o,j)=>outcomes[j]?.witness(o)??"false"),',
			"equal(a.worst,decimal(risk.worst)),equal(a.expected,`(* 10000 ${decimal(risk.expected)})`),",
			"equal(a.breach,decimal(risk.breachBps)),equal(a.percentile,decimal(risk.percentile)),",
			"equal(`(display (/ ${a.tail} ${a.mass}))`,decimal(risk.tail)),",
			'risk.perOutcome===undefined?equal(a.units,"0"):all(`(> ${a.units} 0)`,equal(`(display ${a.unit})`,decimal(risk.perOutcome)))),"sat");}',
			'for(const item of [report.choice,...(best&&!("status" in best)?[best]:[]),]){',
			'p.check("strictly better policy",`(< ${a[r.objective]} ${exact(p,r,item)[r.objective]})`,"unsat");}',
			"if($earlier){const selected=exact(p,r,report.choice);",
			'p.check("earlier plan ties the selected policy",equal(a[r.objective],selected[r.objective]),"unsat");}',
			"const frontier=report.frontier.map((item)=>exact(p,r,item));",
			'p.check("unrepresented policy",`(not ${any(frontier.map((b)=>covers(b,a)))})`,"unsat");',
			'for(const b of frontier){p.check("dominated frontier member",all(covers(a,b),`(not ${covers(b,a)})`),"unsat");}',
			"}checks+=p.prove();}",
		].join("\n"),
	).statements[0];
	ok(scope && plans);
	const holes = new Map<string, ts.Node>();
	bind(scope, plans, holes);
	const earlier = holes.get("$earlier");
	ok(earlier && ts.isBinaryExpression(earlier));
	const order = parse("i<r.plans.findIndex((x)=>x.id===report.choice.plan)")
		.statements[0];
	ok(order && ts.isExpressionStatement(order));
	bind(order.expression, earlier, new Map());
	const branch = statements[start + 1];
	const pair = parse(`if(report.status==="optimal"&&report.frontier.length>1){
 const uniqueness=problem();
 const vectors=report.frontier.map((item)=>exact(uniqueness,r,item));
 const left=uniqueness.fresh("Int"),right=uniqueness.fresh("Int");
 uniqueness.requireTerm(earlierPair(left,right,String(vectors.length)));
 const first=frontierVector(uniqueness,vectors,left);
 const second=frontierVector(uniqueness,vectors,right);
 uniqueness.check("frontier pair has a witness","true","sat");
 uniqueness.check("duplicate or dominated vector",covers(first,second),"unsat");
 checks+=uniqueness.prove();
 }`).statements[0];
	ok(branch && pair);
	bind(pair, branch, new Map());
	return earlier.operatorToken.getText();
}
const orderOperator = verifyProjection(implementation);
for (const [from, to] of [
	["if (supplied !== undefined) deepStrictEqual(supplied, actual);", ""],
	[
		"if (supplied !== undefined) deepStrictEqual(supplied, actual);",
		'if (report.status !== "incomplete") deepStrictEqual(supplied, actual);',
	],
	["if (supplied !== undefined ||", "if (false ||"],
	["replay.confirm(report);", ""],
	["return { checks, report };", "return { checks, report: actual };"],
	["const p = problem();", "return { checks, report };"],
	["checks += p.prove();", ""],
	["cash: decimal(o.cash)", "cash: decimal(o.exposure)"],
	["units: decimal(o.units)", "units: decimal(o.cash)"],
	["exposure: decimal(o.exposure)", "exposure: decimal(o.cash)"],
	["weight: decimal(o.probabilityBps)", "weight: decimal(o.units)"],
	["i < r.plans.findIndex", "i <= r.plans.findIndex"],
	["covers(b, a)", "covers(a, b)"],
	["if (item.plan !== plan.id)", "if (item.plan === plan.id)"],
	['"infeasible plan", "true", "unsat"', '"infeasible plan", "false", "unsat"'],
	['r.objective === "unit"', 'r.objective !== "unit"'],
] as const) {
	const changed = implementation.replace(from, to);
	ok(changed !== implementation, from);
	throws(() => verifyProjection(changed), { name: "AssertionError" });
}
for (const key of fields)
	throws(() =>
		verifyProjection(
			implementation.replace(
				`field("${key}")`,
				`field("${key === "unit" ? "units" : "unit"}")`,
			),
		),
	);
throws(() =>
	verifyProjection(
		implementation.replace("covers(first, second)", "covers(second, first)"),
	),
);

const proof = readFileSync(
	new URL("FrontierPair.smt2", import.meta.url),
	"utf8",
)
	.replace("@pair", earlierPair("i", "j", "n"))
	.replace(
		"@row",
		frontierRow("i", "cursor", "chosen", "(select rows cursor)"),
	);
function check(input: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
}
strictEqual(check(proof), "unsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(<= 0 i)", "true"],
	["(< i j)", "(<= i j)"],
	["(< j n)", "(<= j n)"],
	["(= i cursor)", "(= j cursor)"],
	["(= chosen (select rows cursor))", "true"],
	["(select rows cursor)", "(select rows (+ cursor 1))"],
] as const)
	strictEqual(check(proof.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Symbolic frontier pairs cover precisely every earlier rival and recover every projected score",
);

const certificateProof = readFileSync(
	new URL("PlanCertificate.smt2", import.meta.url),
	"utf8",
).replace("@earlier", orderOperator);
strictEqual(check(certificateProof), "unsat" + "\nsat".repeat(5));
for (const [from, to] of [
	["(< index selected)", "(<= index selected)"],
	["(< value global)", "false"],
	["(< value local)", "false"],
	["(<= breach budget)", "(< breach budget)"],
	["(> units 0)", "true"],
	["(and forward (not reverse))", "forward"],
	["(not represented)", "false"],
	["(not best)", "false"],
] as const) {
	ok(certificateProof.includes(from), from);
	strictEqual(
		check(certificateProof.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
}
console.log(
	"Plan solver queries exclude earlier ties, missed or dominated alternatives and false infeasibility",
);

const low = tailPortion("cost", "weight", "low");
const high = tailPortion("cost", "weight", "high");
const identity = readFileSync(
	new URL("PivotIdentity.smt2", import.meta.url),
	"utf8",
)
	.replace("@threshold", tailThreshold("s", "i", "mass"))
	.replace("@strictLow", low.high)
	.replace("@inclusiveLow", low.covered)
	.replace("@strictHigh", high.high)
	.replace("@inclusiveHigh", high.covered);
strictEqual(check(identity), "unsat" + "\nsat".repeat(4));
for (const [from, to] of [
	["(> i mass)", "(>= i mass)"],
	["(<= s mass)", "true"],
	["(> cost low)", "(>= cost low)"],
	["(>= cost low)", "(> cost low)"],
	["(> cost high)", "(>= cost high)"],
	["(>= cost high)", "(> cost high)"],
	["(or seenLow (= cost low))", "seenLow"],
	["(or seenHigh (= cost high))", "(= cost high)"],
] as const) {
	ok(identity.includes(from), from);
	strictEqual(check(identity.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Independent score replays select the same supported percentile for every distribution",
);
