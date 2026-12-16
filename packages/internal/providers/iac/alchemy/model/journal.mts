import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";

import { matcher, parse, read, translator } from "./routing-syntax.mts";

const { capture, match } = matcher();
const folder = "../dist/domain/backend-routing/";
match(
	parse(`import * as Effect from "effect/Effect";
import { EpochNumber, FleetId } from "./ids.js";
import { ObservationSecond, RoutingEvidence, RoutingSignalsApi, } from "./RoutingSignal.aggregate.js";
export const routingJournal=Effect.gen(function*(){
const client=yield* RoutingSignalsApi.clientInProcess;
const run=Effect.runPromiseWith(yield* Effect.context());
return(key)=>{
const aggregateId=FleetId.make(key);
return async(message)=>{
const revision=EpochNumber.make(message.revision);
if(message.kind==="settle"){
await run(client.SettleRoute({aggregateId,revision,evidence:RoutingEvidence.make(message.evidence),success:message.success,}));
return;
}
const observed=ObservationSecond.make(message.observed);
if(message.kind==="hold"){await run(client.HoldRoute({aggregateId,revision,observed}));return;}
await run(client.ReserveRoute({aggregateId,revision,observed,evidence:RoutingEvidence.make(message.evidence),}));
};
};
});`),
	parse(read(`${folder}journal.js`)),
);
const program = parse(read(`${folder}RoutingSignal.aggregate.js`));
function property(name: string) {
	const nodes: ts.PropertyAssignment[] = [];
	function visit(n: ts.Node) {
		if (ts.isPropertyAssignment(n) && n.name.getText() === name) nodes.push(n);
		ts.forEachChild(n, visit);
	}
	visit(program);
	strictEqual(nodes.length, 1);
	const node = nodes[0];
	ok(node);
	return node;
}
const expected = parse(`const contract={
keyOf:(cmd)=>cmd.aggregateId,
decide:{
ReserveRoute:(s,c)=>{
if($reserve)return new SignalRefused({revision:c.revision});
return [new RouteReserved({revision:c.revision,observed:c.observed,evidence:c.evidence,}),];
},
HoldRoute:(s,c)=>{
if($hold)return new SignalRefused({revision:c.revision});
return [new RouteHeld({revision:c.revision,observed:c.observed})];
},
SettleRoute:(s,c)=>{
if($settle)return new SignalRefused({revision:c.revision});
if($failure)return [new RouteHeld({revision:s.revision,observed:s.observed})];
return [new RouteApplied({revision:s.revision,observed:s.observed,evidence:s.evidence,}),];
},
},
evolve:{
RouteReserved:(_,e)=>({_tag:"Pending",revision:e.revision,observed:e.observed,evidence:e.evidence,}),
RouteHeld:(_,e)=>({_tag:"Held",revision:e.revision,observed:e.observed,}),
RouteApplied:(_,e)=>({_tag:"Applied",revision:e.revision,observed:e.observed,evidence:e.evidence,}),
},
};`);
const statement = expected.statements[0];
ok(statement && ts.isVariableStatement(statement));
const contract = statement.declarationList.declarations[0]?.initializer;
ok(contract && ts.isObjectLiteralExpression(contract));
for (const field of contract.properties) {
	ok(ts.isPropertyAssignment(field));
	match(field, property(field.name.getText()));
}
const atoms = new Map(
	Object.entries({
		"s._tag": "phase",
		'"Pending"': "2",
		'"Idle"': "0",
		"s.revision": "revision",
		"s.observed": "observed",
		"c.revision": "incoming",
		"c.observed": "stamp",
		"s.evidence": "ticket",
		"c.evidence": "receipt",
		"c.success": "success",
		"0": "0",
	}),
);
const emit = translator(atoms);
const definitions = [...capture]
	.map(
		([key, node]) => `(define-fun guard${key.slice(1)} () Bool ${emit(node)})`,
	)
	.join("\n");
const engine = read("../../../../../engine/model/Journal.smt2");
const call = engine.match(
	/\(assert (\(ite observe [\s\S]+?\))\)\n\(define-fun add/,
);
ok(call?.[1]);
const admission = read("JournalAdmission.smt2")
	.replace("; predicates", definitions)
	.replace("@precondition", call[1]);
const script = engine
	.replace(call[0], `${admission}\n(define-fun add`)
	.replace(
		"(and (not observe) success) sent",
		"(and (not observe) (not guardfailure)) sent",
	);
const check = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(check(script), "unsat\nunsat\nsat\nsat\nsat\nsat\nsat\nunsat");
for (const guard of ["reserve", "hold", "settle", "failure"]) {
	const pattern = new RegExp(`guard${guard} \\(\\) Bool .*`);
	strictEqual(
		check(script.replace(pattern, `guard${guard} () Bool false)`)).split(
			"\n",
		)[1],
		"sat",
		guard,
	);
}
console.log(
	"Emitted Alchemy commands, refusal guards and event replay refine engine journal induction",
);
function checkBinding(source: ts.SourceFile, name: string, body: string) {
	const declarations = source.statements
		.filter(ts.isVariableStatement)
		.filter((s) =>
			s.declarationList.declarations.some((d) => d.name.getText() === name),
		);
	strictEqual(declarations.length, 1);
	const pattern = parse(body).statements[0],
		actual = declarations[0];
	ok(pattern && actual);
	match(pattern, actual);
}
checkBinding(program, "initial", 'const initial = { _tag: "Idle" };');
checkBinding(
	program,
	"ObservationSecond",
	'export const ObservationSecond = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(Schema.brand("ObservationSecond"));',
);
checkBinding(
	program,
	"RoutingEvidence",
	'export const RoutingEvidence = Schema.NonEmptyString.pipe(Schema.brand("RoutingEvidence"));',
);
checkBinding(
	program,
	"stamp",
	"const stamp = { revision: EpochNumber, observed: ObservationSecond };",
);
checkBinding(
	program,
	"ticket",
	"const ticket = { ...stamp, evidence: RoutingEvidence };",
);
checkBinding(
	parse(read(`${folder}ids.js`)),
	"EpochNumber",
	'export const EpochNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(Schema.brand("EpochNumber"));',
);
const prefix = script.lastIndexOf("(assert (not (and");
ok(prefix > 0);
const history = script.slice(0, prefix);
const tokens = history + read("TicketHistory.smt2");
const totals =
	history + read("../../../../../engine/model/JournalCardinality.smt2");
const before = "unsat\nunsat\nsat\nsat\nsat\nsat\nsat\n";
strictEqual(check(tokens), `${before}unsat\nunsat\nsat\nsat\nsat`);
strictEqual(check(totals), `${before}unsat\nunsat\nunsat\nsat\nsat`);
for (const [from, to] of [
	["(store tokens incoming proposed)", "(store tokens revision proposed)"],
	["(store dates incoming stamp)", "(store dates incoming observed)"],
	["(ite add proposed ticket)", "ticket"],
	["(bound (or pending applied)", "(bound applied"],
	[
		"(assert accepted)",
		"(assert (or accepted (and pending (not observe) (= incoming revision))))",
	],
] as const)
	strictEqual(check(tokens.replace(from, to)).split("\n")[8], "sat", from);
const boundary = history.indexOf("(assert accepted)");
ok(boundary > 0);
const replay =
	history.slice(0, boundary).replace("QF_AUFLIA", "ALL") +
	read("JournalReplay.smt2");
strictEqual(
	check(replay),
	"unsat\nunsat\nsat\nunsat\nsat\nsat\nsat\nunsat\nunsat\nsat\nsat\nsat\nsat\nsat",
);
for (const [from, to] of [
	["(updated replay key event)", "replay"],
	["(row 3 revision observed ticket)", "(row 3 revision stamp ticket)"],
	["(row 2 incoming stamp receipt)", "(row 2 incoming stamp ticket)"],
	["(row 1 revision observed 0)", "(row 1 revision observed ticket)"],
	["(updated journal key expectedEntry)", "(updated journal foreignKey event)"],
	["(distinct foreignKey key)", "true"],
	["(ite accepted incoming revision)", "incoming"],
	["(ite (and accepted observe) stamp observed)", "stamp"],
	["(ite reserve 2 1)", "1"],
	["(ite guardfailure 1 3)", "2"],
	["(or obs (< r latest) (distinct tag 2))", "true"],
] as const)
	strictEqual(check(replay.replace(from, to)).split("\n")[3], "sat", from);
for (const [from, to] of [
	["(ite reserve receipt 0)", "ticket"],
	["(ite success ticket 0)", "0"],
	[
		"(updated replay key event) replay",
		"(updated replay key event) (store replay key event)",
	],
	[
		"(updated replay key event)",
		"(updated (store replay foreignKey event) key event)",
	],
	[
		"(updated replay key event)",
		"(updated replay key (row 1 incoming stamp ticket))",
	],
	["(and pending (= evidence ticket))", "false"],
	["(updated replay foreignKey concurrent)", "replay"],
] as const)
	strictEqual(check(replay.replace(from, to)).split("\n")[8], "sat", from);
strictEqual(
	check(replay.replace("(row 0 0 0 0)", "(row 0 0 1 0)")).split("\n")[7],
	"sat",
);
