import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind } from "./bind.mts";
import { traversal } from "./traversal.mts";

const read = (name: string) =>
	readFileSync(new URL(name, import.meta.url), "utf8");
const parse = (code: string) =>
	ts.createSourceFile("visits.mts", code, ts.ScriptTarget.Latest, true);
const file = parse(read("visits.mts"));
const replay = file.statements.find(
	(s) => ts.isFunctionDeclaration(s) && s.name?.text === "replayVisits",
);
ok(replay && ts.isFunctionDeclaration(replay) && replay.body);
const statements = replay.body.statements;
const choose = statements.findIndex(
	(s) => ts.isFunctionDeclaration(s) && s.name?.text === "select",
);
ok(choose >= 4);
const loop = statements.find(ts.isForStatement);
ok(
	loop &&
		ts.isBlock(loop.statement) &&
		!loop.initializer &&
		!loop.condition &&
		!loop.incrementor,
);
const actual = [
	...statements.slice(choose - 4, choose + 1),
	...loop.statement.statements,
];
const expected = parse(`
const root: Branch = {width:0,digit:0};
let pending=0n;
let leaves=1n;
let cursor=root;
function select(width:number){
 ok(Number.isSafeInteger(width)&&width>0);
 const prior=cursor.next;
 if(prior){
 strictEqual(prior.width,width,"unstable choice width");
 cursor=prior;
 return prior.digit;
 }
 const branch:Branch={width,digit:0,parent:cursor};
 cursor.next=branch;
 cursor=branch;
 pending+=BigInt(width-1);
 leaves+=BigInt(width)-1n;
 return 0;
}
cursor=root;
try{leaf();}catch(cause){$catch;}
strictEqual(cursor.next,undefined);
visits++;
if(pending===0n||visits===r.limit)break;
let next:Branch=cursor;
while(next.parent && $full)next=next.parent;
ok(next.parent);
delete next.next;
next.digit++;
pending--;`);
const holes = new Map<string, ts.Node>();
strictEqual(actual.length, expected.statements.length);
for (const [i, pattern] of expected.statements.entries()) {
	const node = actual[i];
	ok(node);
	if (ts.isTryStatement(pattern)) {
		ok(ts.isTryStatement(node) && node.catchClause && !node.finallyBlock);
		bind(pattern.tryBlock, node.tryBlock, holes);
		continue;
	}
	bind(pattern, node, holes);
}
const full = holes.get("$full");
ok(full && ts.isBinaryExpression(full));
strictEqual(full.left.getText(), "next.digit + 1");
strictEqual(full.right.getText(), "next.width");
const op = full.operatorToken.getText();
ok(op === "===" || op === "!==");
const script = read("ReplayCarry.smt2")
	.replace("@open", traversal("open"))
	.replace("@done", traversal("done"))
	.replace(
		"@climb",
		op === "===" ? "(= (+ index 1) width)" : "(distinct (+ index 1) width)",
	);
const run = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(run(script), "unsat\nsat\nsat");
for (const [term, mutant] of [
	["(= (+ index 1) width)", "(= index width)"],
	["(ite (climb index width) stop depth)", "depth"],
	["(+ work 1)", "work"],
	["(- width (+ index 1) 1)", "(- width index 1)"],
	["(- pending 1)", "pending"],
] as const)
	strictEqual(
		run(script.replace(term, mutant).split("(query carry)")[0] ?? ""),
		"sat",
		term,
	);
console.log(
	"Linked replay climbs exactly the exhausted suffix and consumes one pending sibling at the compiled advance depth",
);
