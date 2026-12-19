import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "./bind.mts";
import { earlierPair, frontierRow } from "./verify-commercial.mts";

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
	ok(plans && ts.isForOfStatement(plans));
	strictEqual(plans.expression.getText(), "r.plans.entries()");
	strictEqual(plans.initializer.getText(), "const [i, plan]");
	function noExit(node: ts.Node) {
		if (ts.isContinueStatement(node)) {
			const parent = node.parent;
			ok(
				ts.isIfStatement(parent) &&
					parent.thenStatement === node &&
					!node.label,
			);
			strictEqual(parent.expression.getText(), "item.plan !== plan.id");
			return;
		}
		if (ts.isFunctionLike(node)) return;
		ok(
			!ts.isReturnStatement(node) && !ts.isBreakStatement(node),
			node.getText(),
		);
		ts.forEachChild(node, noExit);
	}
	noExit(plans);
	ok(ts.isBlock(plans.statement));
	const scope = parse(`const p=problem();
const outcomes=r.scenarios.map((s)=>scenario(p,r,plan,s,meters.readings.get(s)));
const a=scores(p,r,outcomes);`);
	bind(
		scope,
		block(plans.statement.statements.slice(0, scope.statements.length)),
		new Map(),
	);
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
}
verifyProjection(implementation);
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
