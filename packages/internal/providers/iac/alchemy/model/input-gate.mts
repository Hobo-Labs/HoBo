import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { matcher, parse, read, translator } from "./routing-syntax.mts";

const gates = parse(read("../node_modules/alchemy/lib/Workers/InputGate.js"));
const protocol = parse(`export const makeInputGate=Effect.sync(()=>{
 let nextCall=0;
 let holder;
 let pending=0;
 let exclusive=0;
 let checking=false;
 const waiters=[];
 const release=()=>{
 holder=undefined;
 const next=waiters[0];
 if(next===undefined)return;
 holder=next.call;
 for(let i=0;i<waiters.length;){
 const waiter=waiters[i];
 if(waiter.call!==holder){i++;continue;}
 waiters.splice(i,1);
 waiter.granted=true;
 pending++;
 waiter.resume(Effect.void);
 }
 };
 const scheduleCheck=()=>{
 if(checking)return;
 checking=true;
 setImmediate(()=>{
 checking=false;
 if($release)release();
 });
 };
 const done=Effect.sync(()=>{pending--;scheduleCheck();});
 const acquire=(call)=>Effect.callback((resume)=>{
 if($take){
 holder=call;
 pending++;
 resume(Effect.void);
 return;
 }
 const waiter={call,resume,granted:false};
 waiters.push(waiter);
 return Effect.sync(()=>{
 const index=waiters.indexOf(waiter);
 if(index>=0)waiters.splice(index,1);
 else if(waiter.granted){pending--;scheduleCheck();}
 });
 });
 const currentCall=Effect.gen(function*(){return (yield* CurrentCall)??nextCall++;});
 return {
 call:(effect)=>Effect.suspend(()=>effect.pipe(Effect.provideService(CurrentCall,nextCall++),Effect.provideService(Scheduler.PreventSchedulerYield,true))),
 storage:(effect)=>Effect.flatMap(currentCall,(call)=>Effect.flatMap(acquire(call),()=>Effect.ensuring(Effect.provideService(effect,CurrentCall,call),done))),
 exclusive:(effect)=>Effect.flatMap(currentCall,(call)=>Effect.flatMap(acquire(call),()=>Effect.suspend(()=>{
 exclusive++;
 return Effect.ensuring(Effect.provideService(effect,CurrentCall,call),Effect.sync(()=>{exclusive--;}).pipe(Effect.andThen(done)));
 }))),
 };
});`);
function gate(file: ts.SourceFile) {
	const matches = file.statements.filter(
		(s) =>
			ts.isVariableStatement(s) &&
			s.declarationList.declarations[0]?.name.getText() === "makeInputGate",
	);
	strictEqual(matches.length, 1);
	const node = matches[0];
	ok(node && ts.isVariableStatement(node));
	return node.declarationList;
}
const { match, capture } = matcher();
match(gate(protocol), gate(gates));
const emit = translator(
	new Map(
		Object.entries({
			holder: "holder",
			call: "call",
			pending: "pending",
			exclusive: "exclusive",
			undefined: "(- 1)",
			"0": "0",
		}),
	),
);
export const gateScript = read("InputGate.smt2").replace(
	/@(\w+)/g,
	(_, name: string) => {
		const term = capture.get("$" + name);
		ok(term);
		return emit(term);
	},
);
const check = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(
	check(gateScript),
	"unsat" + "\nsat".repeat(8) + "\nunsat\nsat\nsat\nunsat\nsat\nsat\nsat",
);
for (const [from, to] of [
	["(= holder call)", "true"],
	["(= holder (- 1))", "false"],
	["(= pending 0)", "true"],
	["(ite release grants 0)", "0"],
	["(or giveBack finish)", "finish"],
	["(ite enter 1 0)", "0"],
	["(ite leave (- 1) 0)", "0"],
] as const) {
	ok(gateScript.includes(from));
	strictEqual(check(gateScript.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"The installed input gate preserves storage ownership through completion, cancellation and reentrant exclusive sections",
);
for (const [from, to] of [
	["(ite same index (+ index 1))", "(+ index 1)"],
	["(ite same (- length 1) length)", "length"],
	["(ite same (+ selected 1) selected)", "selected"],
	["(ite same (- matching 1) matching)", "matching"],
] as const)
	strictEqual(check(gateScript.replace(from, to)).split("\n")[9], "sat", from);
for (const [from, to] of [
	["(or (not poll) (> pending 0))", "true"],
	["(and take rivalWrite)", "(and start rivalWrite)"],
	["(= sameFiberGroup (= call mine))", "true"],
] as const)
	strictEqual(check(gateScript.replace(from, to)).split("\n")[12], "sat", from);
