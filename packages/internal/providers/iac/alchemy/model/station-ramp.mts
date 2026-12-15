import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { matcher, parse, read, translator } from "./routing-syntax.mts";

const { match, capture } = matcher();
const ids = parse(read("../dist/domain/stations/ids.js"));
function declaration(file: ts.SourceFile, key: string) {
	const statement = file.statements.find(
		(item) =>
			ts.isVariableStatement(item) &&
			item.declarationList.declarations[0]?.name.getText() === key,
	);
	ok(statement, key);
	return statement;
}
const spec =
	parse(`export const RampWeightPercent = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })).pipe(Schema.brand("RampWeightPercent"));
export const ProgressiveRampPlan=Schema.NonEmptyArray(RampWeightPercent).check(Schema.makeFilter((steps)=>{
let previous=$initial;
for(const current of steps){
 if($invalid)return false;
 previous=$updated;
}
return $terminal;
},$options)).pipe(Schema.brand("ProgressiveRampPlan"));`);
for (const name of ["RampWeightPercent", "ProgressiveRampPlan"])
	match(declaration(spec, name), declaration(ids, name));
capture.delete("$options");
const handler = parse(`const command={
RecordRampStep: (state, cmd, ctx) => {
 if(ctx.version!==cmd.expectedVersion || ctx.version >= 9007199254740991 - 1) {
 return new CutoverPreconditionRefused({reason:"preconditions-failed",});
 }

if (state._tag !== "Ramping") {
return new CutoverNotInProgress({ phase: state._tag });
}
if ($refused) {
return new CutoverPreconditionRefused({ reason: "ramp-not-monotonic", });
}
return [new CutoverRampAdvanced({targetWeightPercent: cmd.targetWeightPercent,to: state.challenger,}),];
},
};`);
function step(file: ts.SourceFile) {
	let value: ts.Node | undefined;
	function find(node: ts.Node) {
		if (
			ts.isPropertyAssignment(node) &&
			node.name.getText() === "RecordRampStep"
		) {
			ok(!value);
			value = node;
		}
		ts.forEachChild(node, find);
	}
	find(file);
	ok(value);
	return value;
}
match(
	step(handler),
	step(parse(read("../dist/domain/stations/TrafficRoute.aggregate.js"))),
);
const emit = translator(
	new Map(
		Object.entries({
			"0": "0",
			"100": "100",
			previous: "previous",
			current: "current",
			"cmd.targetWeightPercent": "current",
			"state.targetWeightPercent": "previous",
		}),
	),
);
const script = read("StationRamp.smt2").replace(/@(\w+)/g, (_, key: string) => {
	const node = capture.get(`$${key}`);
	ok(node, key);
	capture.delete(`$${key}`);
	return emit(node);
});
strictEqual(capture.size, 0);
function run(input: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in"], {
		input,
		encoding: "utf8",
	}).trim();
}
strictEqual(run(script), "unsat\nsat\nunsat\nsat\nsat\nsat");
for (const [from, to, i] of [
	["initial () Int 0", "initial () Int 1", 0],
	["(not (<= current previous))", "(not (< current previous))", 2],
	[
		"extends () Bool (not (<= current previous))",
		"extends () Bool (or (= count 0) (> current previous))",
		2,
	],
	["updated () Int current", "updated () Int previous", 2],
	["(= previous 100)", "(>= previous 99)", 2],
] as const)
	strictEqual(run(script.replace(from, to)).split("\n")[i], "sat", from);
console.log(
	"Every accepted ramp refines the compiled weight guard and ends at 100 within 100 steps",
);
export const rampPrefix = script.slice(0, script.indexOf("(push)"));
