import { ok, strictEqual } from "node:assert/strict";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { matcher, parse, read } from "./routing-syntax.mts";

const file = (path: string) => "../node_modules/" + path + ".js";
const rivet = "@alchemy.run/rivet/lib/";
const workers = "alchemy/lib/Workers/";
function verify(path: string, patterns: string[]) {
	const source = parse(read(file(path)));
	const nodes: ts.Node[] = [];
	function visit(n: ts.Node) {
		nodes.push(n);
		ts.forEachChild(n, visit);
	}
	visit(source);
	for (const pattern of patterns) {
		const frame = parse("function* inspect(){" + pattern + ";}").statements[0];
		ok(frame && ts.isFunctionDeclaration(frame) && frame.body);
		const stmt = frame.body.statements[0];
		ok(stmt && ts.isExpressionStatement(stmt), pattern);
		const term = stmt.expression;
		const found = nodes.filter(
			(n) =>
				n.kind === term.kind &&
				n.getText().replaceAll(/\s/g, "") ===
					term.getText().replaceAll(/\s/g, ""),
		);
		strictEqual(found.length, 1, pattern);
		const item = found[0];
		ok(item);
		matcher().match(term, item);
	}
}
for (const path of [
	rivet + "ObjectHost",
	rivet + "DurableObjectState",
	rivet + "internal/Runtime",
]) {
	const caller = createRequire(new URL(file(path), import.meta.url));
	strictEqual(
		realpathSync(caller.resolve("alchemy/Workers/InputGate")),
		realpathSync(
			fileURLToPath(new URL(file(workers + "InputGate"), import.meta.url)),
		),
	);
}
verify(rivet + "ObjectHost", [
	"yield* Layer.buildWithScope(InputGate,yield* Scope.make())",
	"objectStorage(state.storage)",
	"build.pipe(Effect.provideService(ObjectState, objectState(state, storage)),Effect.provide(callbacks.callbacks))",
	"(effect)=>gateExclusive(effect)",
	"storageCallbacks(storage, {set:(at)=>state.storage.setAlarm(at),get:state.storage.getAlarm(),})",
	"()=>callbacks.fire",
	"storage.put(keyOrEntries,value)",
	"storage.delete(keyOrKeys)",
	"(key)=>storage.get(key)",
]);
verify(rivet + "internal/Runtime", [
	"Context.make(DurableObjectState,makeDurableObjectState(c,activation,sockets,c.vars.callbacks))",
	'instance.execute((shape)=>runFiredAlarm(c,activation,token,typeof shape.alarm==="function"?Effect.suspend(()=>shape.alarm()):undefined).pipe(Effect.provideService(Awaiting,receive(undefined)),Effect.catchCause((cause)=>Effect.logError("Durable Object alarm could not run",cause))))',
	"instance.execute((shape)=>{constructed();return fn(shape);},onExit)",
]);
verify(rivet + "DurableObjectState", [
	"(effect)=>Effect.andThen(notAwaited(activation),gateStorage(effect))",
	"(key)=>gated(ops.get(key))",
	"(key,value)=>gated(ops.put(key,value))",
	"(key)=>gated(ops.delete(key))",
	"(options)=>gated(ops.list(options))",
	"Effect.exit(handler??Effect.void)",
]);
verify(workers + "DurableObjectBridge", [
	"runtime?.inputGate?Context.add(exported.services,InstanceInputGate,Effect.runSync(makeInputGate)):exported.services",
	"Effect.andThen(event.holdExporters,gateCall(Effect.suspend(()=>fn(shape))))",
]);
verify(workers + "InputGate", [
	"ctx.inputGate=true",
	"Effect.flatMap(Effect.serviceOption(InstanceInputGate),(gate)=>Option.isSome(gate)?gate.value.call(effect):effect)",
	"Effect.flatMap(Effect.serviceOption(InstanceInputGate),(gate)=>Option.isSome(gate)?gate.value.storage(effect):effect)",
]);
verify(workers + "StorageCallbacks", [
	"Effect.exit(handler.run(job.payload))",
	"yield* storage.delete(key)",
]);
console.log(
	"Rivet alarm, callback and storage paths use the installed instance input gate",
);
