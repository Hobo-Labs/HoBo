import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import ts from "typescript";
import { gateScript } from "./input-gate.mts";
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
}));
if(phase==="complete") yield* clearPrefix(\`rd:\${enc(target)}:\`);
if($again) yield* jobs.schedule(\`drive:\${target}\`,0);`,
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
const waiterProtocol = parse(`const enc = encodeURIComponent;
const waitingPrefix = (target) => \`rw:\${enc(target)}:\`;
const tellWaiting = Effect.fn(function* (target) {
const prefix = waitingPrefix(target);
let after;
let all = true;
while (true) {
const rows = yield* storage.list({
prefix,
...(after === undefined ? {} : { startAfter: after }),
limit: 128,
});
if (rows.length === 0)
return all;
const told = yield* Effect.forEach(rows, ([row]) => bounded(net.consumer.ready(target, decodeURIComponent(row.slice(prefix.length)), 0)).pipe(Effect.as([row]), Effect.catchCause(() => Effect.succeed([]))), { concurrency: FanOut.RUN_CALLS });
yield* storage.delete(told.flat());
all = $after;
after = rows[rows.length - 1][0];
}
});
const handlers={begin: (target, plan) => storage.exclusive(Effect.gen(function* () {
const state = yield* getState(target);
if (state !== undefined) {
if (!run.samePlan(state.plan, plan))
return { status: "changed", started: state.plan };
return {
status: state.phase === "complete" ? "complete" : "started",
};
}
yield* storage.put({
[stateKey(target)]: { plan, phase: run.firstPhase },
});
yield* jobs.schedule(\`drive:\${target}\`, 0);
return { status: "started" };
})),
phase: (target) => Effect.map(getState(target), (state) => state?.phase ?? "unknown"),
past: tellWaiting,whenReady: (target, key) => storage.exclusive(Effect.gen(function* () {
const phase = (yield* run.phase(target));
if ($register)
yield* storage.put({ [\`\${waitingPrefix(target)}\${enc(key)}\`]: true });
return phase;
})),ready: (target, waitMillis = 0) => Effect.gen(function* () {
const told = yield* storage.exclusive(Effect.gen(function* () {
yield* trace("told-ready", { key: host.key, target });
if (target !== host.target()) {
yield* stale(target);
return "settled";
}
if (yield* storage.get(doneKey(target)))
return "settled";
const backfill = yield* begin(target);
if (!backfill.ready)
yield* storage.put({ [backfillKey(target)]: { ...backfill, ready: true } });
return "pending";
}));
if (told === "settled")
return told;
yield* jobs.schedule(jobId(target), 0);
if (waitMillis <= 0)
return told;})};
const merge = (target) => Effect.gen(function* () {
const backfill = yield* storage.get(backfillKey(target));
if (!backfill)
return false;
if (!backfill.ready) {
if (backfill.pushed)
return false;
const phase = yield* net.run
.whenReady(target, host.key)
.pipe(Effect.catchCause(() => Effect.void));
if ($retry)
return yield* Effect.as(retry.later(jobId(target), RETRY_MS), true);
yield* trace("waiting", { key: host.key, target, phase });
if ($wait)
return false;
yield* storage.exclusive(Effect.gen(function* () {
const current = yield* storage.get(backfillKey(target));
if (current)
yield* storage.put({ [backfillKey(target)]: { ...current, ready: true } });
}));
}});
const drive=(target)=>Effect.gen(function*(){const state = yield* getState(target);
if (state === undefined)
return;
if ($reschedule)
yield* jobs.schedule(\`drive:\${target}\`, options.againMillis);
if (state.phase === "complete")
return;});`);
const waiting = matcher();
for (const id of ["enc", "waitingPrefix", "tellWaiting"])
	waiting.match(declaration(waiterProtocol, id), declaration(backfill, id));
function property(root: ts.Node, id: string) {
	return unique(
		root,
		(n) =>
			ts.isPropertyAssignment(n) &&
			n.name.getText() === id &&
			(id !== "phase" || ts.isArrowFunction(n.initializer)) &&
			(id !== "ready" || n.getText().includes("waitMillis = 0")),
	);
}
for (const id of ["begin", "phase"])
	waiting.match(property(waiterProtocol, id), property(fan, id));
for (const id of ["whenReady", "past"])
	waiting.match(property(waiterProtocol, id), property(backfill, id));
for (const [template, actual] of [
	[declaration(waiterProtocol, "merge"), declaration(backfill, "merge")],
	[property(waiterProtocol, "ready"), property(backfill, "ready")],
	[declaration(waiterProtocol, "drive"), drive],
] as const) {
	const block = (n: ts.Node) => {
		ok(ts.isVariableDeclaration(n) || ts.isPropertyAssignment(n));
		const fn = n.initializer;
		ok(fn && ts.isArrowFunction(fn) && ts.isCallExpression(fn.body));
		strictEqual(fn.body.expression.getText(), "Effect.gen");
		strictEqual(fn.body.arguments.length, 1);
		const gen = fn.body.arguments[0];
		ok(gen && ts.isFunctionExpression(gen) && gen.asteriskToken);
		return gen.body.statements;
	};
	ok(ts.isVariableDeclaration(actual) || ts.isPropertyAssignment(actual));
	ok(ts.isVariableDeclaration(template) || ts.isPropertyAssignment(template));
	ok(template.initializer && ts.isArrowFunction(template.initializer));
	ok(actual.initializer && ts.isArrowFunction(actual.initializer));
	strictEqual(
		template.initializer.parameters.length,
		actual.initializer.parameters.length,
	);
	for (const [i, arg] of template.initializer.parameters.entries()) {
		const a = actual.initializer.parameters[i];
		ok(a);
		waiting.match(arg, a);
	}
	const body = block(actual);
	for (const [i, item] of block(template).entries()) {
		const statement = body[i];
		ok(statement);
		waiting.match(item, statement);
	}
}
const guard = translator(
	new Map(
		Object.entries({
			phase: "phase",
			'"ready"': "2",
			'"complete"': "3",
			all: "all",
			"told.flat().length": "told",
			"rows.length": "length",
			"run.past": "true",
			undefined: "false",
			"state.phase": "phase",
			"run.firstPhase": "1",
			"yield* run.past(target)": "after",
		}),
	),
);
const waiter = read("BackfillWaiting.smt2").replace(
	/@(\w+)/g,
	(_, name: string) => {
		const node =
			waiting.capture.get("$" + name) ??
			capture.get(name === "advance" ? "$complete" : "$" + name);
		ok(node, name);
		if (name === "advance" || name === "again") {
			return translator(
				new Map([
					["state.plan.singleSource", "single"],
					["state.phase", "phase"],
					['"ready"', "2"],
					["phase", "advanced"],
					['"complete"', "3"],
					["run.past", "true"],
					["undefined", "false"],
				]),
			)(node);
		}
		if (name === "retry")
			return translator(
				new Map([
					["phase", "received"],
					["undefined", "false"],
				]),
			)(node);
		return guard(node);
	},
);
strictEqual(check(waiter), "unsat" + "\nsat".repeat(9));
for (const [from, to] of [
	["(distinct phase 2)", "true"],
	[
		"(distinct phase 2) (distinct phase 3))) current",
		"true (distinct phase 3))) current",
	],
	["(distinct true false)", "false"],
	["(ite (or single (= phase 2)) 3 2)", "2"],
	["(= received false)", "(or (= phase 0) (not received))"],
	["(< registered crossed)", "true"],
	["(+ sent added suffixSent)", "(+ sent added suffix)"],
	["(distinct phase 3)", "true"],
	["(and all", "(and true"],
	["(= told length)", "true"],
	["(ite success 1 0)", "1"],
	["(- rank length)", "rank"],
	["(not after)", "false"],
	["(and success (not stale) (not done))", "false"],
] as const)
	strictEqual(check(waiter.replace(from, to)).split("\n")[0], "sat", from);
const jobProtocol = parse(`const jobKey = (id) => \`bf:job:\${id}\`;
const jobs={schedule: (id, afterMillis) => provide(Effect.gen(function* () {
const due = (yield* now) + afterMillis;
const stored = yield* state.storage.get(jobKey(id));
const existing = $running
? undefined
: stored;
if ($keep)
return;
const token = yield* random.uuidV4();
yield* state.storage.put(jobKey(id), {
due: $min ? Math.min(existing.due, due) : due,
token,
});
if (ticking) {
dirty = true;
return;
}
yield* tickBy(due);
}).pipe(Effect.orDie)),};
function* tick(){for (const [key, job] of due) {
runs += 1;
current = { id: key.slice("bf:job:".length), token: job.token };
yield* run(current.id);
current = undefined;
const after = yield* state.storage.get(key);
if ($remove)
yield* state.storage.delete(key);
}}`);
const durable = parse(
	read("../node_modules/@alchemy.run/domain/lib/DurableObjects.js"),
);
function runtime(root: ts.Node) {
	return unique(
		root,
		(n) =>
			ts.isVariableDeclaration(n) && n.name.getText() === "backfillRuntime",
	);
}
const scheduler = matcher();
for (const id of ["jobKey", "jobs"])
	scheduler.match(
		declaration(jobProtocol, id),
		declaration(runtime(durable), id),
	);
const cleanup = (root: ts.Node) =>
	unique(
		root,
		(n) => ts.isForOfStatement(n) && n.expression.getText() === "due",
	);
scheduler.match(cleanup(jobProtocol), cleanup(runtime(durable)));
const jobGuard = translator(
	new Map(
		Object.entries({
			stored: "stored",
			undefined: "false",
			"current?.id": "sameId",
			id: "true",
			"stored.token": "prior",
			"current.token": "original",
			existing: "existing",
			"existing.due": "previous",
			due: "request",
			"after?.token": "observed",
			"job.token": "original",
		}),
	),
);
const jobProof = read("BackfillJob.smt2").replace(
	/@(\w+)/g,
	(_, name: string) => {
		const node = scheduler.capture.get("$" + name);
		ok(node);
		return jobGuard(node);
	},
);
strictEqual(check(jobProof), "unsat" + "\nsat".repeat(8));
for (const [from, to] of [
	["(= prior original)", "true"],
	["(= sameId true)", "true"],
	["(<= previous request)", "(< previous request)"],
	["(ite (distinct existing false)", "(ite true"],
	["(= observed original)", "true"],
	["(distinct fresh original)", "true"],
	["(distinct later original)", "true"],
] as const)
	strictEqual(check(jobProof.replace(from, to)).split("\n")[0], "sat", from);
const dispatchProtocol = parse(`const REGISTER_JOB = "bf-register";
function* view(){const runtime = yield* backfillRuntime(random, (id) => Effect.flatMap(state.storage.get(ID_KEY), (key) => {
if (id.startsWith("bf-scan:"))
return scannerFor().run(id);
if (id.startsWith("drive:"))
return runFor().run(id);
if (key === undefined)
return Effect.void;
if (id === "bf-flush")
return sourceFor(key).flush;
if (id === REGISTER_JOB)
return registerJob(net, { source: kit.name, id: key }, sourceFor(key), runtime.jobs);
if (id.startsWith("bf-merge:"))
return ensureRegistered(net, { source: kit.name, id: key }).pipe(Effect.andThen(consumerFor(key).merge(id.slice("bf-merge:".length))), Effect.catchCause(() => runtime.jobs.schedule(id, REGISTER_RETRY_MS)));
return Effect.void;
}));}
function* projection(){const runtime = yield* backfillRuntime(random, (id) => id.startsWith("bf-scan:")
? scannerFor().run(id)
: id.startsWith("drive:")
? runFor().run(id)
: Effect.flatMap(state.storage.get(ID_KEY), (key) => key !== undefined && id.startsWith("bf-merge:")
? consumerFor(key).merge(id.slice("bf-merge:".length))
: Effect.void));}
const callbacks={run: (id) => (id.startsWith("drive:") ? drive(id.slice("drive:".length)) : Effect.void),run: (id) => Effect.gen(function* () {
const { next } = yield* step(id.slice("bf-scan:".length));
if (next === "now")
yield* jobs.schedule(id, 0);
}).pipe(Effect.catchCause(() => retry.later(id, RETRY_MS))),};
const jobId = (target) => \`bf-scan:\${target}\`;
const jobId = (target) => \`bf-merge:\${target}\`;`);
const memory = parse(
	read("../node_modules/@alchemy.run/domain/lib/InMemory.js"),
);
function registrations(root: ts.Node, predicate: (n: ts.Node) => boolean) {
	const result: ts.Node[] = [];
	function visit(node: ts.Node) {
		if (predicate(node)) result.push(node);
		ts.forEachChild(node, visit);
	}
	visit(root);
	return result;
}
function compareRegistrations(
	source: ts.Node,
	implementation: ts.Node,
	test: (n: ts.Node) => boolean,
	count: number,
) {
	const expected = registrations(source, test);
	const actual = registrations(implementation, test);
	strictEqual(expected.length, count);
	strictEqual(actual.length, count);
	for (const [index, node] of actual.entries()) {
		const protocol = expected[index];
		ok(protocol);
		if (ts.isPropertyAssignment(protocol) && ts.isPropertyAssignment(node))
			matcher().match(protocol.initializer, node.initializer);
		else matcher().match(protocol, node);
	}
}
compareRegistrations(
	dispatchProtocol,
	durable,
	(n) =>
		ts.isCallExpression(n) &&
		n.expression.getText() === "backfillRuntime" &&
		n.getText().includes('id.startsWith("bf-scan:")'),
	2,
);
matcher().match(
	declaration(dispatchProtocol, "REGISTER_JOB"),
	declaration(durable, "REGISTER_JOB"),
);
compareRegistrations(
	dispatchProtocol,
	backfill,
	(n) => ts.isVariableDeclaration(n) && n.name.getText() === "jobId",
	2,
);
for (const [root, marker] of [
	[fan, "drive:"],
	[backfill, "bf-scan:"],
] as const)
	compareRegistrations(
		dispatchProtocol,
		root,
		(n) =>
			ts.isPropertyAssignment(n) &&
			n.name.getText() === "run" &&
			n.getText().includes(marker),
		1,
	);
const handlers = parse(`memoryJobs(address,(id)=>role.run(id));
memoryJobs(address,(id)=>role.run(id));
memoryJobs(address,(id)=>role.merge(id.slice("bf-merge:".length)));
memoryJobs(address,(id)=>role.merge(id.slice("bf-merge:".length)));`);
compareRegistrations(
	handlers,
	memory,
	(n) =>
		ts.isCallExpression(n) &&
		n.expression.getText() === "memoryJobs" &&
		(n.getText().includes("role.run(") || n.getText().includes("role.merge(")),
	4,
);
const ids = read("BackfillDispatch.smt2");
strictEqual(check(ids), "unsat" + "\nsat".repeat(3));
for (const [from, to] of [
	["key 7", "key 6"],
	["0) 8", "0) 7"],
	["1) 6 9", "1) 5 9"],
	["1) 6 9", "1) 6 8"],
	['str.prefixof "drive:"', 'str.prefixof "bf-merge:"'],
] as const)
	strictEqual(check(ids.replace(from, to)).split("\n")[0], "sat", from);
{
	const inMemoryProtocol = parse(`
const scheduled=new Set();
const memoryJobs=(address,run)=>({
 schedule:(id,afterMillis)=>Effect.suspend(()=>{
 const key=\`\${address}|\${id}\`;
 if(afterMillis>0)return timer(\`bf|\${key}\`,now()+afterMillis,run(id).pipe(Effect.catchCause((cause)=>Effect.sync(()=>failures.push(cause)))));
 if(scheduled.has(key))return Effect.void;
 scheduled.add(key);
 return enqueueWork([{run:Effect.suspend(()=>{
 scheduled.delete(key);
 return run(id).pipe(Effect.catchCause((cause)=>Effect.sync(()=>failures.push(cause))));
 }),label:\`backfill \${key}\`,lane:undefined,},]);
 }),
});
const enqueueWork=(work)=>Effect.suspend(()=>{
 pending.push(...work);
 if(options.manual||draining||pending.length===0)return Effect.void;
 draining=true;
 return Effect.forkDetach(drain).pipe(Effect.asVoid);
});
const timers=new Map();
const fireDue=Effect.suspend(()=>{
 const due=[...timers.values()].filter((timer)=>$due);
 return Effect.forEach(due,(timer)=>timer.fire,{discard:true});
});
const timer=(key,at,fire,exclusive=(effect)=>effect)=>Effect.suspend(()=>{
 const armed={at,fire:exclusive(Effect.suspend(()=>{
 if($stale)return Effect.void;
 timers.delete(key);
 return fire;
 })),};
 timers.set(key,armed);
 if(options.manual)return Effect.void;
 const wait=Effect.suspend(()=>{
 if(timers.get(key)!==armed)return Effect.void;
 const left=at-now();
 return left>0?Effect.sleep(left).pipe(Effect.andThen(wait)):fireDue;
 });
 return Effect.forkDetach(wait).pipe(Effect.asVoid);
});
`);
	const scheduling = matcher();
	for (const name of [
		"scheduled",
		"memoryJobs",
		"enqueueWork",
		"timers",
		"fireDue",
		"timer",
	])
		scheduling.match(
			declaration(inMemoryProtocol, name),
			declaration(memory, name),
		);
	const due = scheduling.capture.get("$due");
	const stale = scheduling.capture.get("$stale");
	ok(due && stale);
	const predicate = translator(
		new Map([
			["timer.at", "deadline"],
			["now()", "clock"],
			["timers.get(key)", "token"],
			["armed", "snapshot"],
		]),
	);
	const queueModel = read("BackfillQueue.smt2")
		.replace("@due", predicate(due))
		.replace("@valid", `(not ${predicate(stale)})`);
	const answers = check(queueModel).split("\n");
	strictEqual(answers.join(" "), "unsat sat sat sat sat sat unsat sat sat sat");
	for (const [from, to, index] of [
		["(not held)", "true", 0],
		["invoke false", "invoke true", 0],
		["pushWork 1", "pushWork 2", 0],
		["dequeue (- 1)", "dequeue 0", 0],
		["(<= deadline clock)", "(< deadline clock)", 6],
		["(distinct token snapshot)", "(= token snapshot)", 6],
		["fires 0 live", "fires live live", 6],
		["(+ issued 1)", "issued", 6],
	] as const)
		strictEqual(
			check(queueModel.replace(from, to)).split("\n")[index],
			"sat",
			from,
		);
	console.log(
		"Immediate backfill coalescing and delayed timer replacement preserve per-key invariants",
	);
}
{
	const format = parse(`
const targetId=(target)=>\`\${target.kind}:\${target.name}\${target.generation?\`\${target.inPlace?"@":"#"}\${target.generation}\`:""}\`;
const address=\`node:\${path}\`;
const address=\`scanner:\${target}/\${ref.source}/\${ref.id}\`;
const address=\`run:\${target}\`;
const address=\`source:\${kit.name}/\${id}\`;
const address=\`consumer:\${target}/\${key}\`;
const address=\`source:\${kit.name}/\${key}\`;
const address=\`consumer:\${target}/\${key}\`;
`);
	const catchUp = parse(
		read("../node_modules/@alchemy.run/domain/lib/CatchUp.js"),
	);
	matcher().match(
		declaration(format, "targetId"),
		declaration(catchUp, "targetId"),
	);
	compareRegistrations(
		format,
		memory,
		(n) => ts.isVariableDeclaration(n) && n.name.getText() === "address",
		7,
	);
	const names = new Set<string>();
	let viewCount = 0;
	const root = new URL("../dist/domain/", import.meta.url);
	for (const file of readdirSync(root, {
		recursive: true,
		encoding: "utf8",
	}).filter((path) => path.endsWith(".js"))) {
		const tree = parse(read("../dist/domain/" + file));
		for (const call of registrations(
			tree,
			(n) =>
				ts.isCallExpression(n) &&
				/^Domain\.(View|Aggregate|Projection)$/.test(n.expression.getText()),
		)) {
			ok(ts.isCallExpression(call));
			const name = call.arguments[0];
			ok(name && ts.isStringLiteral(name));
			ok(/^[A-Za-z0-9]+$/.test(name.text) && !names.has(name.text));
			names.add(name.text);
			if (call.expression.getText() === "Domain.View") viewCount++;
			else strictEqual(call.expression.getText(), "Domain.Aggregate");
		}
	}
	strictEqual(names.size, 29);
	strictEqual(viewCount, 14);
	for (const [file, count] of [
		[fan, 4],
		[backfill, 16],
	] as const) {
		const calls = registrations(
			file,
			(n) =>
				ts.isCallExpression(n) && n.expression.getText() === "jobs.schedule",
		);
		strictEqual(calls.length, count);
		for (const call of calls) {
			ok(ts.isCallExpression(call));
			const id = call.arguments[0]?.getText();
			ok(
				id &&
					(file === fan
						? id === "`drive:${target}`"
						: ['"split"', '"bf-flush"', "jobId(target)", "id"].includes(id)),
				id,
			);
		}
	}
	const keyKernel = parse(
		read("../node_modules/@alchemy.run/domain/lib/Kernel.js"),
	);
	const keyContract = parse(`
const id=(delivery)=>\`\${CatchUp.targetId(delivery.target)}|\${delivery.key}\`;
const targetOf=(subscriber)=>{
 const generation=generationOf(subscriber.kind,subscriber.name);
 return {kind:subscriber.kind,name:subscriber.name,...(generation>0?{generation}:{}),...(generation>0&&inPlace(subscriber.kind,subscriber.name)?{inPlace:true}:{}),};
};
const targetIdOf=(kind,name)=>CatchUp.targetId(targetOf({kind,name}));
const kit={get target(){return targetIdOf("view",view.viewName);}};
`);
	for (const name of ["targetOf", "targetIdOf"])
		matcher().match(
			declaration(keyContract, name),
			declaration(keyKernel, name),
		);
	matcher().match(
		declaration(keyContract, "id"),
		declaration(declaration(keyKernel, "revisions"), "id"),
	);
	compareRegistrations(
		keyContract,
		keyKernel,
		(n) =>
			ts.isGetAccessorDeclaration(n) &&
			n.name.getText() === "target" &&
			n.getText().includes("view.viewName"),
		1,
	);
	for (const call of registrations(
		backfill,
		(n) => ts.isCallExpression(n) && n.expression.getText() === "retry.later",
	)) {
		ok(ts.isCallExpression(call));
		const id = call.arguments[0]?.getText();
		ok(id && ['"bf-flush"', "jobId(target)", "id"].includes(id), id);
	}
	for (const [sep, position] of [
		["|", "b (str.len a)"],
		["|", "i (- (str.len b) (str.len a) 1)"],
		["/", "b (str.len a)"],
	] as const) {
		const pair = read("JobPair.smt2")
			.replaceAll("@sep", sep)
			.replace("@guard", `(distinct (str.at ${position}) "${sep}")`);
		strictEqual(check(pair), "unsat\nunsat\nsat");
		strictEqual(
			check(pair.replace("(distinct (str.at", "(= (str.at")).split("\n")[0],
			"sat",
		);
		strictEqual(
			check(
				pair.replace('(str.++ x "' + sep + '" y)', '(str.++ x "' + sep + '")'),
			).split("\n")[1],
			"sat",
		);
	}
	console.log(
		"Backfill addresses and job keys separate registered names from arbitrary object identifiers",
	);
}
let tickScript: string;
{
	const callbacks = parse(`
const TICK_RUNS=64;
const TICK_MILLIS=5_000;
function* setup(){const tickLock=yield* Semaphore.make(1);
const tickBy=(due)=>Effect.gen(function*(){
 const pending=yield* state.storage.get("bf:tick");
 if($reuse)return;
 const at=yield* now;
 const progress=((yield* state.storage.get("bf:tick-progress"))??0)+1;
 yield* callback.schedule("tick",{after:\`\${Math.max(0,due-at)} millis\`,payload:{},progress,});
 yield* state.storage.put({"bf:tick":due,"bf:tick-progress":progress});
}).pipe(Effect.orDie,tickLock.withPermits(1));
const tick=Effect.gen(function*(){
 yield* state.storage.delete("bf:tick");
 ticking=true;
 const started=yield* now;
 let runs=0;
 while(true){
 dirty=false;
 const at=yield* now;
 const rows=[...(yield* state.storage.list({prefix:"bf:job:",})).entries(),];
 const due=rows.filter(([,job])=>job.due<=at);
 const spent=$spent;
 if($stop){
 ticking=false;
 const next=Math.min(...rows.map(([,job])=>job.due));
 if(Number.isFinite(next))yield* tickBy(spent?Math.min(next,at):next);
 return;
 }
for(const [key,job] of due){
 runs+=1;
 current={id:key.slice("bf:job:".length),token:job.token};
 yield* run(current.id);
 current=undefined;
 const after=yield* state.storage.get(key);
 if(after?.token===job.token)yield* state.storage.delete(key);
 }
 }
}).pipe(Effect.ensuring(Effect.sync(()=>{ticking=false;current=undefined;})));}
`);
	const alarm = matcher();
	for (const name of ["TICK_RUNS", "TICK_MILLIS", "tickLock", "tickBy", "tick"])
		alarm.match(
			declaration(callbacks, name),
			declaration(name.startsWith("TICK_") ? durable : runtime(durable), name),
		);
	const emit = translator(
		new Map(
			Object.entries({
				runs: "runs",
				at: "at",
				started: "started",
				TICK_RUNS: "64",
				TICK_MILLIS: "5000",
				"due.length": "ready",
				"0": "0",
				dirty: "dirty",
				spent: "spent",
				pending: "prior",
				due: "deadline",
				"pending !== undefined": "pending",
			}),
		),
	);
	const problem = read("BackfillTick.smt2").replace(
		/@(\w+)/g,
		(_, id: string) => {
			const term = alarm.capture.get("$" + id);
			ok(term);
			return emit(term);
		},
	);
	tickScript = problem;
	strictEqual(check(problem), "unsat" + "\nsat".repeat(7));
	for (const [from, to] of [
		["(>= runs 64)", "(> runs 64)"],
		["(>= (- at started) 5000)", "(> (- at started) 5000)"],
		["(not dirty)", "true"],
		["(<= prior deadline)", "(< prior deadline)"],
		["(< at earliest)", "(> at earliest)"],
		["(- deadline clock)", "deadline"],
		["(+ progress 1)", "progress"],
	] as const) {
		ok(problem.includes(from), from);
		strictEqual(check(problem.replace(from, to)).split("\n")[0], "sat", from);
	}
	console.log(
		"Serialized backfill callbacks preserve the earliest deadline and expose dirty-snapshot races at budget exhaustion",
	);
}
{
	const handlers = parse(
		read("../node_modules/alchemy/lib/Workers/StorageCallbacks.js"),
	);
	const expected = parse(`let firing=false;
 let again=false;
 const fire=Effect.suspend(()=>{
 if($busy){again=true;return Effect.void;}
 firing=true;
 const loop=Effect.suspend(()=>{
 again=false;
 return pass.pipe(Effect.andThen(Effect.suspend(()=>($again?loop:Effect.void))));
 });
 return loop.pipe(Effect.ensuring(Effect.sync(()=>{firing=false;})));
 });
 handlers.set(name,{run:(payload)=>Effect.scoped(handler(payload)).pipe(Effect.provide(context)),});
 `);
	const calls = matcher();
	for (const id of ["firing", "again", "fire"])
		calls.match(declaration(expected, id), declaration(handlers, id));
	compareRegistrations(
		expected,
		handlers,
		(n) => ts.isCallExpression(n) && n.expression.getText() === "handlers.set",
		1,
	);
	for (const [source, count] of [
		[handlers, 0],
		[backfill, 0],
		[fan, 1],
	] as const) {
		const forks = registrations(
			source,
			(n) =>
				ts.isCallExpression(n) &&
				n.expression.getText().startsWith("Effect.fork"),
		);
		strictEqual(forks.length, count);
		if (count) ok(forks[0]?.getText().startsWith("Effect.forkChild(relay"));
	}
	const alarm = translator(
		new Map([
			["firing", "firing"],
			["again", "again"],
		]),
	);
	const proof =
		model.split("(push)")[0] +
		read("CallbackPass.smt2").replace(/@(\w+)/g, (_, name: string) => {
			const term = calls.capture.get("$" + name);
			ok(term);
			return alarm(term);
		});
	strictEqual(check(proof), "unsat" + "\nsat".repeat(5));
	for (const [from, to] of [
		["(and arriving (not firing))", "arriving"],
		["(and arriving firing)", "false"],
		["(not failed) again", "(not failed) true"],
		["(ite finish false firing)", "firing"],
		["(+ children 1)", "children"],
		["(+ replies 1)", "replies"],
		["(- replies 1)", "replies"],
		["(= active 0)", "(<= active 1)"],
	] as const) {
		ok(proof.includes(from), from);
		strictEqual(check(proof.replace(from, to)).split("\n")[0], "sat", from);
	}
	console.log(
		"Durable callback passes exclude overlap and the coordinator accounts for every child reply before exit",
	);

	function context(prefix: string, script: string) {
		const start = script.indexOf("(push)");
		ok(start > 0);
		const terms = script.slice(0, start).replace("(set-logic QF_LIA)", "");
		const names = new Set(
			Array.from(
				terms.matchAll(/\((?:declare-const|define-fun) (\w+)\b/g),
				(m) => m[1],
			),
		);
		return terms.replace(/\b\w+\b/g, (id) =>
			names.has(id) ? prefix + "_" + id : id,
		);
	}
	const merged = read("BackfillExclusion.smt2").replace(
		"@contexts",
		[
			context("gate", gateScript),
			context("job", jobProof),
			context("tick", tickScript),
			context("frame", proof),
		].join("\n"),
	);
	strictEqual(check(merged), "unsat" + "\nsat".repeat(5));
	for (const [from, to] of [
		["(or (not gate_poll) (> gate_pending 0))", "true"],
		["(= gate_holder alarm)", "true"],
		["(= gate_holder gate_call)", "true"],
		["(= passes (ite flag 1 0))", "true"],
		["(= job_lateWrite (> followingWrites 0))", "true"],
		["(=> tick_dirty (or included (> followingWrites 0)))", "true"],
		["(= job_observed job_original)", "true"],
	] as const) {
		ok(merged.includes(from), from);
		strictEqual(check(merged.replace(from, to)).split("\n")[0], "sat", from);
	}
	console.log(
		"The Rivet gate and single callback pass exclude cross-call replacement loss and dirty exit races",
	);
}
