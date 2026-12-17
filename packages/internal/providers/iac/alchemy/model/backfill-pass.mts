import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { matcher, parse, read, translator } from "./routing-syntax.mts";

const fan = parse(read("../node_modules/@alchemy.run/domain/lib/FanOut.js"));
const backfill = parse(
	read("../node_modules/@alchemy.run/domain/lib/Backfill.js"),
);
function unique(root: ts.Node, test: (node: ts.Node) => boolean) {
	const nodes: ts.Node[] = [];
	function walk(n: ts.Node) {
		if (test(n)) nodes.push(n);
		ts.forEachChild(n, walk);
	}
	walk(root);
	strictEqual(nodes.length, 1);
	const first = nodes[0];
	ok(first);
	return first;
}
const drive = unique(
	fan,
	(n) => ts.isVariableDeclaration(n) && n.name.getText() === "drive",
);
const cap = unique(
	fan,
	(n) => ts.isVariableDeclaration(n) && n.name.getText() === "RUN_CALLS",
);
ok(ts.isVariableDeclaration(cap));
strictEqual(cap.initializer?.getText(), "6");
const loop = unique(
	drive,
	(n) =>
		ts.isWhileStatement(n) && n.getText().startsWith("while (queue.length"),
);
ok(ts.isBlock(loop.parent));
const statements = loop.parent.statements;
const { match, capture } = matcher();
function segment(first: string, pattern: string) {
	const at = statements.findIndex((s) => s.getText().startsWith(first));
	ok(at >= 0, first);
	const fn = parse("function* part(){" + pattern + "}").statements[0];
	ok(fn && ts.isFunctionDeclaration(fn) && fn.body);
	for (const [i, stmt] of fn.body.statements.entries()) {
		const actual = statements[at + i];
		ok(actual);
		match(stmt, actual);
	}
}
segment(
	"const quiet =",
	`const quiet=options.waitMillis<=0;const pass=run.pass(target,state,deadline);
const entries=yield* relay.frontier(pass,run.roots(pass,state),deadline,run.frontierSize,run.expand);
const todo=[];
for(const entry of entries??[])if((yield* storage.get(doneKey(target,state.phase,entry)))===undefined)todo.push(entry);
const before=yield* getProgress(target);
let progress={
target,phase:state.phase,subtrees:entries?.length??before?.subtrees??0,
done:(entries?.length??0)-todo.length,
instances:before?.phase===state.phase?before.instances:0,
passes:(before?.phase===state.phase?before.passes:0)+1,
refused:before?.refused??0,startedAt:before?.startedAt??started,updatedAt:started,
...(before?.lastError===undefined?{}:{lastError:before.lastError}),
};
yield* storage.put({[progressKey(target)]:progress});
let window=state.window??RUN_WINDOW;
let growing=state.window===undefined;
const queue=[...todo];
let active=0;
let calls=0;
let refused=0;
let done=$initial;
let cutAt=0;
const finished=yield* Queue.unbounded();
while(queue.length>0||active>0){
const open=quiet||(yield* Clock.currentTimeMillis)<deadline;
while($launch){
const batch=queue.splice(0,Math.max(1,Math.round(window/RUN_CALLS)));
const launched=yield* Clock.currentTimeMillis;
const name=$name;
yield* Effect.forkChild(relay.run(name,pass,batch).pipe(Effect.flatMap((result)=>Queue.offer(finished,{batch,result,launched}))));
active+=1;
}
if($idle)break;
const {batch,result,launched}=yield* Queue.take(finished);
active-=1;
refused+=result.refused;
const marks={};
const back=[];
batch.forEach((entry,i)=>{
if($mark)marks[doneKey(target,state.phase,entry)]=true;
else back.push(entry);
});
progress={
...progress,done:progress.done+Object.keys(marks).length,
instances:progress.instances+(result.instances??0),refused:progress.refused+result.refused,
updatedAt:yield* Clock.currentTimeMillis,
...(result.failure===undefined?{}:{lastError:result.failure}),
};
yield* storage.put({...marks,[progressKey(target)]:progress});
if(result.refused>0){
growing=false;
if(launched>=cutAt){
window=Math.max(1,window/2);
cutAt=yield* Clock.currentTimeMillis;
}
}else{
const step=batch.length;
window=Math.min(todo.length,growing?window+step:window+(step*step)/window);
}
if(back.length===0)continue;
if(quiet){done=false;continue;}
queue.push(...back);
if(back.length===batch.length)yield* Effect.sleep($sleep);
}
if($remaining)done=false;
window=Math.max(1,Math.round(window));
yield* Effect.logInfo($log);
if($repeat){
const misses=(state.misses??0)+1;
yield* storage.put({[stateKey(target)]:{...state,misses,window}});
return yield* jobs.schedule($id,Math.min(RELAY_RETRY_MAX_MS,options.againMillis*2**(misses-1)));
}
const phase=run.nextPhase(state);
const updatedAt=yield* Clock.currentTimeMillis;
yield* storage.exclusive(storage.put({
[stateKey(target)]:{plan:state.plan,phase,window},
[progressKey(target)]:{...progress,phase,updatedAt},
}));`,
);
const run = unique(
	backfill,
	(n) => ts.isCallExpression(n) && n.expression.getText() === "FanOut.makeRun",
);
const firstPhase = unique(
	run,
	(n) => ts.isPropertyAssignment(n) && n.name.getText() === "firstPhase",
);
ok(ts.isPropertyAssignment(firstPhase));
strictEqual(firstPhase.initializer.getText(), '"discover"');
const next = unique(
	run,
	(n) => ts.isPropertyAssignment(n) && n.name.getText() === "nextPhase",
);
const expected = parse(
	'const rule={nextPhase:(state)=>$complete?"complete":"ready"}',
);
match(unique(expected, ts.isPropertyAssignment), next);
for (const name of ["name", "sleep", "log", "id"]) {
	const node = capture.get("$" + name);
	ok(node);
	function guard(value: ts.Node) {
		if (
			ts.isIdentifier(value) &&
			[
				"queue",
				"active",
				"back",
				"todo",
				"entries",
				"batch",
				"done",
				"finished",
			].includes(value.text)
		) {
			const expression = value.text === "todo" ? value.parent : value;
			ok(
				name === "log" &&
					ts.isTemplateSpan(expression.parent) &&
					["done", "todo.length"].includes(expression.getText()),
			);
		}
		ts.forEachChild(value, guard);
	}
	guard(node);
}
const emit = translator(
	new Map(
		Object.entries({
			entries: "listed",
			undefined: "false",
			active: "active",
			open: "open",
			RUN_CALLS: "6",
			"queue.length": "queue",
			"0": "0",
			"result.done[i]": "reply",
			true: "1",
			done: "done",
			"state.plan.singleSource": "single",
			"state.phase": "ready",
			'"ready"': "true",
		}),
	),
);
const model = read("BackfillPass.smt2").replace(
	/@(\w+)/g,
	(_, name: string) => {
		const node = capture.get("$" + name);
		ok(node, name);
		return emit(node);
	},
);
const check = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(check(model), "unsat" + "\nsat".repeat(7));
for (const [from, to] of [
	["(distinct listed false)", "true"],
	["(< active 6)", "(<= active 6)"],
	["(= active 0)", "true"],
	["(= reply 1)", "true"],
	["(> queue 0)", "false"],
	["(not done)", "false"],
	["(ite retry back 0)", "0"],
	["(ite missed false done)", "done"],
	["(or single (= ready true))", "single"],
] as const)
	strictEqual(check(model.replace(from, to)).split("\n")[0], "sat", from);
const relay = matcher();
function declaration(root: ts.Node, name: string) {
	return unique(
		root,
		(n) => ts.isVariableDeclaration(n) && n.name.getText() === name,
	);
}
const fanout = declaration(fan, "RELAY_FANOUT");
ok(ts.isVariableDeclaration(fanout));
strictEqual(fanout.initializer?.getText(), "6");
const tree = parse(`
const item=(pass,ref,until,tally)=>Effect.gen(function*(){
const quiet=until<=(yield* Clock.currentTimeMillis);
while(true){
const left=until-(yield* Clock.currentTimeMillis);
const wait=Math.max(0,Math.min(RELAY_ITEM_WAIT_MS,left));
const done=yield* persist(work.handle(pass,ref,wait),until,()=>work.describe(ref),()=>Effect.succeed(wait+CALL_TIMEOUT_MS),tally);
if(done===true){tally.instances+=1;return true;}
if((yield* Clock.currentTimeMillis)>=until){
if(done===false&&!quiet)yield* Effect.logInfo($pending);
return false;
}
}
});
const through=(name,pass,entries,tally)=>Effect.gen(function*(){
const until=pass.deadline;
const child=(suffix,chunk)=>Effect.map(persist(work.relay(\`\${name}\${suffix}\`,pass,chunk),until,()=>\`relay \${name}\${suffix}\`,()=>Effect.map(Clock.currentTimeMillis,(now)=>until-now+CALL_TIMEOUT_MS),tally),(result)=>{
if(result===undefined)return chunk.map(()=>$failure);
tally.refused+=result.refused;
tally.instances+=result.instances??0;
tally.failure??=result.failure;
return result.done;
});
if($split){
const size=Math.ceil(entries.length/RELAY_FANOUT);
const chunks=Array.from({length:RELAY_FANOUT},(_,i)=>entries.slice(i*size,(i+1)*size)).filter((chunk)=>$keep);
const done=yield* Effect.forEach(chunks,(chunk,i)=>child(\`/\${i}\`,chunk),{concurrency:RELAY_FANOUT,});
return done.flat();
}
const only=entries.length===1?entries[0]:undefined;
if(only!==undefined&&"path" in only){
const next=yield* listed(pass,only.path,until,tally);
if(next===undefined)return [false];
yield* Effect.logDebug($debug);
return [(yield* through(name,pass,next,tally)).every(Boolean)];
}
return yield* Effect.forEach(entries,(entry,i)=>"path" in entry?Effect.map(child(\`.\${i}\`,[entry]),(done)=>done[0]===true):item(pass,entry.ref,until,tally),{concurrency:RELAY_FANOUT});
});
const work={handle:(run,ref,wait)=>$single?Effect.map(net.consumer.start(run.target,ref.id,ref,wait),(started)=>started==="settled"):$discover?net.scanner.scan(run.target,ref,wait):net.scanner.ready(run.target,ref,wait)};
`);
for (const id of ["item", "through"])
	relay.match(declaration(tree, id), declaration(fan, id));
function handler(root: ts.Node) {
	return unique(
		root,
		(n) => ts.isPropertyAssignment(n) && n.name.getText() === "handle",
	);
}
relay.match(handler(tree), handler(backfill));
const lower = translator(
	new Map(
		Object.entries({
			"entries.length": "length",
			RELAY_FANOUT: "6",
			"chunk.length": "(- hi lo)",
			"0": "0",
			false: "false",
			true: "true",
			"run.plan.singleSource": "single",
			"run.phase": "discover",
			'"discover"': "true",
		}),
	),
);
function expression(id: string) {
	const node = relay.capture.get("$" + id);
	ok(node, id);
	return lower(node);
}
let prefix = "(* 6 size)";
for (let i = 5; i >= 0; i--)
	prefix = `(ite (= i ${i}) (* ${i} size) ${prefix})`;
const transfer = read("BackfillRelay.smt2")
	.replace("@prefix", prefix)
	.replace("@size", "(div (+ length 5) 6)")
	.replace("@result", `(ite delivered child ${expression("failure")})`)
	.replace(
		"@handle",
		`(ite ${expression("single")} start (ite ${expression("discover")} scan ready))`,
	)
	.replace("@split", expression("split"))
	.replace("@keep", expression("keep"));
strictEqual(check(transfer), "unsat" + "\nsat".repeat(7));
for (const [from, to] of [
	["(+ length 5)", "length"],
	["(= (* quotient 6) length)", "true"],
	["(+ length 0.001)", "(+ length 1.001)"],
	["(> length 6)", "(>= length 6)"],
	["(* 4 size)", "(* 3 size)"],
	["(> (- hi lo) 0)", "true"],
	["(ite delivered child false)", "child"],
	["(ite found result true)", "true"],
	["(ite (= discover true) scan ready)", "ready"],
	["(ite single start", "(ite single scan"],
] as const)
	strictEqual(check(transfer.replace(from, to)).split("\n")[0], "sat", from);
const scannerScan =
	parse(`const api={scan:(target,ref,waitMillis)=>Effect.gen(function*(){
const state=yield* init(target,ref);
if(state.scanned)return true;
return yield* scanUntil(target,(yield* Clock.currentTimeMillis)+waitMillis);
})}`);
function scanProperty(root: ts.Node) {
	return unique(
		root,
		(n) =>
			ts.isPropertyAssignment(n) &&
			n.name.getText() === "scan" &&
			n.getText().includes("scanUntil"),
	);
}
matcher().match(scanProperty(scannerScan), scanProperty(backfill));
export function verifyDiscovery(barrier: string) {
	function context(input: string) {
		const end = input.indexOf("(push)");
		ok(end > 0);
		return input.slice(0, end).replace(/\(set-logic \w+\)/, "");
	}
	const pass = context(model).replaceAll(/\b(listed|marked|ready)\b/g, (key) =>
		key === "listed"
			? "passListed"
			: key === "marked"
				? "passMarked"
				: "passReady",
	);
	const relayContext = context(transfer)
		.replace("(declare-const single Bool)", "")
		.replaceAll(/\binitialized\b/g, "initializedByReply")
		.replaceAll(/\blisted\b/g, "pathListed")
		.replaceAll(/\bkeep\b/g, "keepChunk");
	const joined = [
		"(set-logic QF_LIRA)",
		pass,
		relayContext,
		context(barrier),
		read("BackfillDiscovery.smt2"),
	].join("\n");
	strictEqual(check(joined), "unsat" + "\nsat".repeat(8));
	for (const [from, to] of [
		["(= discover (not passReady))", "true"],
		["(< created completedAt)", "true"],
		["(ite response 1 0)", "1"],
		["(proofAt i)", "true"],
		["(ite mark 3 (ite quiet 2 0))", "3"],
		["(< completedAt transitionedAt marked)", "true"],
		["(ite direct handle path)", "true"],
		["(and initialized (< marked observed))", "false"],
	] as const)
		strictEqual(check(joined.replace(from, to)).split("\n")[0], "sat", from);
}
