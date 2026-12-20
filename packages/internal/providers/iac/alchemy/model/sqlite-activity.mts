import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { matcher, parse, read, translator } from "./routing-syntax.mts";

const source = read("../dist/host/sqlite/domain-platform-durable.js");
function compile(source: string) {
	const pattern =
		parse(`const hook={activityExecute:(activity,attempt)=>Effect.gen(function*(){
 const instance=yield* WorkflowEngine.WorkflowInstance;
 if(!Number.isSafeInteger(attempt))throw new DomainPersistenceError("domain_workflow_activity_journal.attempt",0);
 const journalKey=JSON.stringify($fields);
 const codec=Schema.toCodecJson(activity.exitSchema);
 const readExit=(json)=>Schema.decodeUnknownEffect(codec)(JSON.parse(json)).pipe(Effect.orDie,Effect.map((exit)=>new Workflow.Complete({exit})));
 const row=loadJournalStmt.get(modelName,journalKey);
 if($hit)return yield* readExit(asText(row.exit_json,"exit_json"));
 const result=yield* inner.activityExecute(activity,attempt);
 if($complete){
 const encoded=yield* Schema.encodeEffect(codec)(result.exit).pipe(Effect.orDie);
 const written=insertJournalStmt.run(modelName,journalKey,JSON.stringify(encoded));
 if($conflict){
 const winner=loadJournalStmt.get(modelName,journalKey);
 if(!winner)throw new DomainPersistenceError("domain_workflow_activity_journal.reload",0);
 return yield* readExit(asText(winner.exit_json,"exit_json"));
 }
 }
 return result;
 })};`).statements[0];
	ok(pattern && ts.isVariableStatement(pattern));
	const obj = pattern.declarationList.declarations[0]?.initializer;
	ok(obj && ts.isObjectLiteralExpression(obj));
	const expected = obj.properties[0];
	ok(expected);
	const { match, capture } = matcher();
	function visit(n: ts.Node) {
		if (
			ts.isPropertyAssignment(n) &&
			n.name.getText() === "activityExecute" &&
			ts.isArrowFunction(n.initializer)
		) {
			ok(expected);
			match(expected, n);
		}
		ts.forEachChild(n, visit);
	}
	visit(parse(source));
	const tuple = capture.get("$fields");
	ok(
		tuple && ts.isArrayLiteralExpression(tuple) && tuple.elements.length === 4,
	);
	const fields = new Map([
		["instance.workflow._tag", "(text (workflow a))"],
		["instance.executionId", "(text (execution a))"],
		["activity.name", "(text (name a))"],
		["attempt", "(integer (attempt a))"],
	]);
	const terms = tuple.elements.map((e) => {
		const term = fields.get(e.getText());
		ok(term);
		fields.delete(e.getText());
		return term;
	});
	const sql = source.replace(/\s+/g, " ");
	ok(
		sql.includes(
			'driver.prepare("SELECT exit_json FROM domain_workflow_activity_journal WHERE model_name = ? AND journal_key = ?")',
		),
	);
	ok(
		sql.includes(
			"driver.prepare(`INSERT INTO domain_workflow_activity_journal (model_name, journal_key, exit_json) VALUES (?, ?, ?) ON CONFLICT(model_name, journal_key) DO NOTHING`)",
		),
	);
	ok(
		sql.includes(
			"CREATE TABLE IF NOT EXISTS domain_workflow_activity_journal ( model_name TEXT NOT NULL, journal_key TEXT NOT NULL, exit_json TEXT NOT NULL, PRIMARY KEY (model_name, journal_key) );",
		),
	);
	const emit = translator(
		new Map([
			["row", "prior"],
			["undefined", "absent"],
			["result._tag", "(ite (= computed absent) 0 1)"],
			['"Complete"', "1"],
			["written.changes", "(ite lost 0 1)"],
			["1", "1"],
		]),
	);
	const transition = read("SqliteActivity.smt2").replace(
		/@(\w+)/g,
		(_, key: string) => {
			const n = capture.get("$" + key);
			ok(n, key);
			return emit(n);
		},
	);
	return {
		transition,
		key: read("ActivityKey.smt2").replace("@fields", terms.join(" ")),
	};
}
const check = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
const compiled = compile(source);
export const activityTransition = compiled.transition;
const prefix = activityTransition.split("(push)")[0];
ok(prefix);
const identity = prefix + compiled.key;
strictEqual(check(identity), "unsat" + "\nsat".repeat(4));
for (const [from, to] of [
	["(row m (stringify", "(row model (stringify"],
	["(faithful probe)", "true"],
	["(integer (attempt a))", "(integer 1)"],
	["(text (name a))", "(text (execution a))"],
	["(store latest key computed)", "(store latest probe computed)"],
] as const) {
	ok(identity.includes(from), from);
	strictEqual(check(identity.replace(from, to)).split("\n")[0], "sat", from);
}
const swapped = compile(
	source.replace(
		/instance\.executionId,\s*activity\.name,/,
		"activity.name, instance.executionId,",
	),
);
strictEqual(check(prefix + swapped.key).split("\n")[0], "sat");
console.log(
	"Serialized SQLite keys preserve the model and all four activity coordinates",
);
const proof = activityTransition;
strictEqual(check(proof), "unsat" + "\nsat".repeat(5));
for (const [from, to] of [
	["(not (distinct prior absent))", "true"],
	["(not interrupted)", "true"],
	["(ite (= computed absent) 0 1)", "0"],
	["(ite lost 0 1)", "1"],
	["(store latest key computed)", "(store latest probe computed)"],
	["(ite inserted computed (select next key))", "computed"],
	["(select stored key)", "(select stored probe)"],
] as const) {
	ok(proof.includes(from), from);
	strictEqual(check(proof.replace(from, to)).split("\n")[0], "sat", from);
}
for (const from of [
	"PRIMARY KEY (model_name, journal_key)",
	"Number.isSafeInteger(attempt)",
	"activity.exitSchema",
	"instance.executionId",
	"activity.name",
	"winner.exit_json",
	"DO NOTHING`)",
]) {
	ok(source.includes(from));
	throws(() => compile(source.replaceAll(from, "invalid")), {
		code: "ERR_ASSERTION",
	});
}
console.log(
	"Completed SQLite activity exits survive replay and concurrent publication for every attempt",
);
