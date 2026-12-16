import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";

const read = (path: string) =>
	readFileSync(new URL(path, import.meta.url), "utf8");
const parse = (source: string) =>
	ts.createSourceFile(
		"compiled.js",
		source,
		ts.ScriptTarget.ES2022,
		true,
		ts.ScriptKind.JS,
	);
const capture = new Map<string, ts.Node>();
function match(pattern: ts.Node, node: ts.Node) {
	if (ts.isIdentifier(pattern) && pattern.text.startsWith("$")) {
		ok(!capture.has(pattern.text));
		capture.set(pattern.text, node);
		return;
	}
	strictEqual(node.kind, pattern.kind, node.getText());
	const children = node.getChildren();
	strictEqual(children.length, pattern.getChildCount(), node.getText());
	if (!children.length) strictEqual(node.getText(), pattern.getText());
	for (const [i, item] of pattern.getChildren().entries()) {
		const actual = children[i];
		ok(actual);
		match(item, actual);
	}
}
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
const ops = new Map(
	Object.entries({
		"===": "=",
		"!==": "distinct",
		"<=": "<=",
		"<": "<",
		"&&": "and",
		"||": "or",
	}),
);
function emit(n: ts.Node): string {
	const atom = atoms.get(n.getText());
	if (atom) return atom;
	if (ts.isParenthesizedExpression(n)) return emit(n.expression);
	if (
		ts.isPrefixUnaryExpression(n) &&
		n.operator === ts.SyntaxKind.ExclamationToken
	)
		return `(not ${emit(n.operand)})`;
	ok(ts.isBinaryExpression(n));
	const op = ops.get(n.operatorToken.getText());
	ok(op);
	return `(${op} ${emit(n.left)} ${emit(n.right)})`;
}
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
