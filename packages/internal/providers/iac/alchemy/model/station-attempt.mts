import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { matcher, parse, read } from "./routing-syntax.mts";
import { activityTransition } from "./sqlite-activity.mts";

const root = "../node_modules/effect/dist/workflow/";
const station = read("../dist/domain/stations/ProgressiveCutover.saga.js");
const runtime = read(root + "internal/activity.js");
function binds(program: string, pattern: string) {
	const file = parse(program);
	for (const expected of parse(pattern).statements) {
		const key = (s: ts.Statement) =>
			ts.isVariableStatement(s)
				? s.declarationList.declarations[0]?.name.getText()
				: s.getText().replace(/\s+/g, "");
		const targets = file.statements.filter((s) => key(s) === key(expected));
		const actual = targets[0];
		ok(actual && targets.length === 1, key(expected));
		const code = parse(actual.getText()).statements[0];
		ok(code);
		matcher().match(expected, code);
	}
}
binds(read(root + "index.js"), 'export * as Activity from "./Activity.js";');
binds(
	read(root + "Activity.js"),
	'import * as internal from "./internal/activity.js"; export const make=internal.make;',
);
function validate(saga: string, source: string) {
	binds(saga, 'import { Activity } from "effect/workflow";');
	let calls = 0;
	function visit(n: ts.Node) {
		if (
			ts.isIdentifier(n) &&
			n.text === "Activity" &&
			!ts.isImportSpecifier(n.parent)
		) {
			const access = n.parent;
			ok(
				ts.isPropertyAccessExpression(access) &&
					access.expression === n &&
					access.name.text === "make",
			);
			const call = access.parent;
			ok(ts.isCallExpression(call) && call.expression === access);
			const parent = call.parent;
			const effect = ts.isPropertyAccessExpression(parent)
				? parent.parent
				: call;
			if (effect !== call)
				strictEqual(
					effect.getText().slice(call.getText().length),
					".pipe(Effect.result)",
				);
			ok(
				ts.isYieldExpression(effect.parent) &&
					effect.parent.asteriskToken &&
					effect.parent.expression === effect,
			);
			calls++;
		}
		ts.forEachChild(n, visit);
	}
	visit(parse(saga));
	strictEqual(calls, 23);
	binds(
		source,
		`
 const EngineTag=Context.Service("effect/workflow/WorkflowEngine");
 export const CurrentAttempt=Context.Reference("effect/workflow/Activity/CurrentAttempt",{defaultValue:()=>1});
 const makeExecute=Effect.fnUntraced(function* (activity){
 const engine=yield* EngineTag;
 const instance=yield* InstanceTag;
 const attempt=yield* CurrentAttempt;
 yield* Effect.annotateCurrentSpan({executionId:instance.executionId});
 const result=yield* Workflow.wrapActivityResult(Effect.map(engine.activityExecute(activity,attempt),result=>{
 if(result._tag==="Suspended"&&result.failed)instance.failed=true;
 return result;
 }),_=>_._tag==="Suspended");
 if(result._tag==="Suspended"){return yield* Workflow.suspend(instance);}
 return yield* result.exit;
 },(effect,activity)=>Effect.withSpan(effect,activity.name,{captureStackTrace:false}));
 `,
	);
	const factory = parse(source).statements.find(
		(s) =>
			ts.isVariableStatement(s) &&
			s.declarationList.declarations[0]?.name.getText() === "make",
	);
	ok(factory && ts.isVariableStatement(factory));
	const fn = factory.declarationList.declarations[0]?.initializer;
	ok(fn && ts.isArrowFunction(fn) && ts.isBlock(fn.body));
	strictEqual(fn.parameters.length, 1);
	strictEqual(fn.parameters[0]?.getText(), "options");
	const statements = fn.body.statements;
	strictEqual(statements.length, 9);
	strictEqual(statements[7]?.getText(), "execute = makeExecute(self);");
	strictEqual(statements[8]?.getText(), "return self;");
	const self = statements[6];
	ok(self && ts.isVariableStatement(self));
	const obj = self.declarationList.declarations[0]?.initializer;
	ok(obj && ts.isObjectLiteralExpression(obj));
	strictEqual(
		obj.properties[0]?.getText().replace(/\s+/g, ""),
		'...Effectable.Prototype({label:"Activity",evaluate(_){returnexecute;}})',
	);
	strictEqual(obj.properties[2]?.getText(), "name: options.name");
	strictEqual(
		obj.properties.filter(
			(p) => ts.isSpreadAssignment(p) || p.name?.getText() === "name",
		).length,
		2,
	);
}
validate(station, runtime);
for (const [token, replacement] of [
	["defaultValue: () => 1", "defaultValue: () => 0"],
	["yield* CurrentAttempt", "1"],
	["activityExecute(activity, attempt)", "activityExecute(activity, 1)"],
	["makeExecute(self)", "makeExecute(options)"],
	["name: options.name", 'name: "fixed"'],
	["return execute;", "return executeWithoutInterrupt;"],
] as const) {
	ok(runtime.includes(token));
	throws(() => validate(station, runtime.replace(token, replacement)), {
		code: "ERR_ASSERTION",
	});
}
throws(() =>
	validate(station.replace("Activity.make", "Activity.retry"), runtime),
);
const journal = activityTransition.split("(push)")[0];
ok(journal);
const proof = journal + read("ActivityAttempt.smt2").replace("@default", "1");
const run = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(run(proof), "unsat" + "\nsat".repeat(4));
for (const [from, to] of [
	["bound value 1", "bound value 0"],
	["(name key) resumedAttempt", "(name key) initialAttempt"],
	["select next retryKey", "select stored retryKey"],
	["(ite inserted computed (select next key))", "computed"],
] as const) {
	ok(proof.includes(from));
	strictEqual(run(proof.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Effect forwards the station attempt unchanged and SQLite isolates every distinct attempt",
);
