import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { bind, parse } from "../../../economics/calculator/model/bind.mts";

const read = (name: string) =>
	readFileSync(new URL(name, import.meta.url), "utf8");
const model = read("UsageCounter.smt2");
const solve = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(solve(model), "unsat\nsat\nsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["adding valid", "adding true"],
	["(>= delta 0)", "true"],
	["(<= total cap)", "true"],
	["(not busy)", "true"],
	["launch pending", "launch 0"],
	["finish 0 sending", "finish 0 0"],
	["(- pending sending)", "0"],
	[
		"ite success (- pending sending) pending",
		"ite finish (- pending sending) pending",
	],
] as const)
	strictEqual(solve(model.replace(from, to)).split("\n")[0], "sat", from);
const expected = parse(`export function createUsageMeter(){
 const counts=new Map();
 const active=new Set();
 return {
 record(backendId,statements=1){
 const total=(counts.get(backendId)??0)+statements;
 if(!Number.isSafeInteger(statements)||statements<0||!Number.isSafeInteger(total))
 throw new PostgresDataError("FLEET_RECORD_INVALID","usage increment or total is outside the safe count range");
 counts.set(backendId,total);
 },
 pending(backendId){return counts.get(backendId)??0;},
 async flush(backends,layout,nowMs){
 const period=billingPeriod(nowMs).id;
 await Promise.all(backends.map(async (backend)=>{
 const id=backend.id;
 const used=counts.get(id)??0;
 if(used===0||active.has(id))return;
 active.add(id);
 try{await addUsage(backend,layout,{period,unit:"operations",used,});}
 catch{return;}
 finally{active.delete(id);}
 counts.set(id,(counts.get(id)??0)-used);
 }));
 },
 };
}`);
const check = (source: string) => {
	const code = parse(source);
	const matches = code.statements.filter((s) =>
		s.getText().startsWith("export function createUsageMeter("),
	);
	strictEqual(matches.length, 1);
	const statement = matches[0];
	ok(statement);
	const fn = expected.statements[0];
	ok(fn);
	bind(fn, statement, new Map());
};
const source = read("../dist/fleet/usage.js");
check(source);
for (const [from, to] of [
	["statements < 0", "statements <= 0"],
	["Number.isSafeInteger(total)", "Number.isInteger(total)"],
	["active.has(id)", "false"],
	["active.delete(id)", "active.add(id)"],
	["- used", "+ used"],
	["await addUsage", "addUsage"],
] as const) {
	ok(source.includes(from));
	throws(() => check(source.replace(from, to)));
}
console.log(
	"Per-backend pending usage and one outstanding write conserve all accepted statement counts",
);
