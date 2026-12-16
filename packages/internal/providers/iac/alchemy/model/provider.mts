import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { matcher, parse, read, translator } from "./routing-syntax.mts";

const { match, capture } = matcher();
const source = parse(read("../dist/domain/stations/TrafficRoute.aggregate.js"));
const fields = new Map<string, ts.PropertyAssignment>();
function collect(node: ts.Node) {
	if (
		ts.isPropertyAssignment(node) &&
		["providerOrigin", "challengerOrigin"].includes(node.name.getText())
	) {
		ok(!fields.has(node.name.getText()));
		fields.set(node.name.getText(), node);
	}
	ts.forEachChild(node, collect);
}
collect(source);
const s = parse(`const spec={
challengerOrigin:({before,after,command})=>$pending,
providerOrigin:({before,after,command})=>{
if($empty)return true;
if($register)return $new;
if($complete)return $promote;
return $keep;
},
};`).statements[0];
ok(s && ts.isVariableStatement(s));
const object = s.declarationList.declarations[0]?.initializer;
ok(object && ts.isObjectLiteralExpression(object));
for (const field of object.properties) {
	ok(ts.isPropertyAssignment(field));
	const implementation = fields.get(field.name.getText());
	ok(implementation);
	match(field, implementation);
}
const emit = translator(
	new Map(
		Object.entries({
			"after._tag": "next",
			"before._tag": "prior",
			"command._tag": "command",
			'"Unregistered"': "0",
			'"TtlLowering"': "1",
			'"Ramping"': "2",
			'"ProposeBudgetMigration"': "3",
			'"RegisterTrafficIncumbent"': "4",
			'"CompleteTrafficCutover"': "5",
			"after.incumbent": "newDefined",
			"before.incumbent": "priorDefined",
			null: "false",
			"before.incumbent.provider": "incumbent",
			"before.challenger.provider": "challenger",
			"command.to.provider": "proposal",
			"command.incumbent.provider": "registration",
			"after.incumbent.provider": "active",
			"after.challenger.provider": "pending",
			"before.incumbent.backendId": "priorId",
			"command.incumbent.backendId": "registrationId",
			"before.challenger.backendId": "challengerId",
			"after.incumbent.backendId": "activeId",
		}),
	),
);
let script = read("ProviderOrigin.smt2");
for (const [id, node] of capture) {
	ok(script.includes(`@${id.slice(1)}`));
	script = script.replace(`@${id.slice(1)}`, emit(node));
}
const check = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(check(script), "sat\nsat\nsat\nsat\nsat\nunsat");
for (const [lhs, rhs] of [
	["registration", "active"],
	["challenger", "active"],
	["incumbent", "active"],
	["pending", "proposal"],
	["pending", "challenger"],
]) {
	const expression = `(= ${lhs} ${rhs})`;
	strictEqual(
		check(script.replace(expression, "true")).split("\n").at(-1),
		"sat",
		expression,
	);
}
