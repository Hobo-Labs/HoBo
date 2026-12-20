import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { matcher, parse, read, translator } from "./routing-syntax.mts";
import { activityTransition } from "./sqlite-activity.mts";
import { appendContext, flagFull } from "./station-version.mts";

const root = parse(`function* compensate(){
const flagReconciliation=(reason)=>routes.send(new FlagCutoverReconciliation({aggregateId:key,reason})).pipe(
 Effect.catchTag("CutoverPreconditionRefused",()=>Effect.void),
 Effect.asVoid
);
let recorded=$initial;
yield* Effect.void.pipe(
 ExecuteProgressiveCutover.withCompensation(()=>Effect.gen(function*(){
 const flaggedAt=yield* Activity.make({
 name:"flag-aborted-cutover",
 success:Schema.Int,
 execute:routes.send(new FlagCutoverReconciliation({
 aggregateId:key,reason:NonEmptyReason.make("cutover-aborted"),
 })).pipe(
 Effect.map((receipt)=>receipt.version),
 Effect.catchTag("CutoverPreconditionRefused",()=>Effect.succeed(0))
 ),
 });
 if($skip){return;}
 yield* Activity.make({
 name:"compensate-restore-ttl-after-record",
 execute:backend.restoreTtl({
 routeId:key,
 ttlSeconds:$requested,
 }).pipe(
 Effect.catchTag("RoutingMutationAmbiguous",()=>Effect.void),
 Effect.asVoid
 ),
 });
 }))
);
recorded=$marked;
let expectedVersion=proposalVersion+1;
}
`).statements[0];
ok(root && ts.isFunctionDeclaration(root) && root.body);
const expected = root.body;
const { match, capture } = matcher();
const order = new Map<string, number>();
let markerUses = 0;
function locate(node: ts.Node) {
	if (ts.isIdentifier(node) && node.text === "recorded") markerUses++;
	if (ts.isForOfStatement(node)) {
		ok(ts.isBlock(node.parent) && !order.has("ramp"));
		const steps = node.parent.statements;
		const registration = steps.findIndex((s) =>
			s.getText().includes("withCompensation"),
		);
		const record = steps.findIndex((s) =>
			s.getText().includes('"record-ttl-lowered"'),
		);
		const firstCall = steps.findIndex((s) =>
			s.getText().includes("backend.lowerTtl"),
		);
		const ramp = steps.indexOf(node);
		for (const [key, index] of Object.entries({
			registration,
			record,
			firstCall,
			ramp,
			mark: record + 1,
			initialize: record + 2,
		})) {
			ok(index >= 0, key);
			order.set(key, index);
		}
		for (const [i, position] of [
			0,
			1,
			registration,
			record + 1,
			record + 2,
		].entries()) {
			const pattern = expected.statements[i],
				step = steps[position];
			ok(pattern && step);
			match(pattern, step);
		}
		strictEqual(node.getText().includes("recorded"), false);
	}
	if (
		ts.isBlock(node) &&
		node.statements.some(
			(s) =>
				s.getText().includes('"flag-aborted-cutover"') &&
				s.getText().startsWith("const flaggedAt"),
		)
	) {
		for (const [i, step] of node.statements.entries()) {
			if (step.getText().includes('"flag-aborted-cutover"'))
				order.set("noticeOrder", i);
			if (step.getText().includes("compensate-restore-ttl-after-record"))
				order.set("restoreOrder", i);
		}
	}
	ts.forEachChild(node, locate);
}
locate(parse(read("../dist/domain/stations/ProgressiveCutover.saga.js")));
const emit = translator(
	new Map(
		Object.entries({
			flaggedAt: "flaggedAt",
			expectedVersion: "expected",
			"1": "1",
			true: "true",
			false: "false",
			recorded: "recorded",
			previousTtlSeconds: "previous",
			lowTtlSeconds: "current",
		}),
	),
);
function render(mutation?: string, change?: string) {
	return read("StationAbort.smt2").replace(/@(\w+)/g, (_, key: string) => {
		if (key === mutation && change) return change;
		if (key === "flagFull") return flagFull.replaceAll("current", "latest");
		const index = order.get(key);
		if (index !== undefined) return String(index);
		const term = capture.get(`$${key}`);
		ok(term, key);
		return emit(term);
	});
}
function run(mutation?: string, change?: string) {
	return solve(render(mutation, change));
}
function solve(input: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		encoding: "utf8",
		input,
	}).trim();
}
strictEqual(run(), "sat\nunsat\nsat\nsat\nsat\nsat\nsat\nsat\nsat");
for (const [key, value] of [
	["flagFull", "false"],
	["initial", "true"],
	["marked", "false"],
	["skip", "recorded"],
	["skip", "(not recorded)"],
	["requested", "current"],
	["noticeOrder", "3"],
	["registration", "4"],
	["mark", "0"],
] as const)
	strictEqual(run(key, value).split("\n")[1], "sat", key);
console.log(
	"Abort compensation precedes provider work and requests reconciliation before any recorded TTL repair",
);

const skip = capture.get("$skip");
ok(
	skip &&
		ts.isBinaryExpression(skip) &&
		skip.operatorToken.kind === ts.SyntaxKind.BarBarToken,
);
strictEqual(skip.left.getText(), "!recorded");
strictEqual(markerUses, 3);
const initialization = read("AbortInitialization.smt2").replace(
	/@(\w+)/g,
	(_, key: string) => {
		if (key === "shortCircuit") return emit(skip.left);
		const index = order.get(key);
		if (index !== undefined) return String(index);
		const term = capture.get("$" + key);
		ok(term, key);
		ok(
			term.kind === ts.SyntaxKind.TrueKeyword ||
				term.kind === ts.SyntaxKind.FalseKeyword,
		);
		return emit(term);
	},
);
strictEqual(solve(initialization), "unsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(not recorded)", "false"],
	["(not recorded)", "true"],
	["true false", "false false"],
	["true false", "true true"],
	["(or (<= cut", "(or true (<= cut"],
	["(+ " + order.get("mark") + " 1)", "0"],
] as const) {
	ok(initialization.includes(from), from);
	strictEqual(
		solve(initialization.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
}
console.log(
	"Compensation reads the saved version only after synchronous initialization",
);
const recordIndex = order.get("record");
const rampIndex = order.get("ramp");
ok(recordIndex !== undefined && rampIndex !== undefined);
const abortPrefix = render().split("(check-sat)")[0];
ok(abortPrefix);
const compensation = abortPrefix
	.replace("(set-logic QF_LIA)", "")
	.replace("(define-fun cap () Int 9007199254740991)", "")
	.replace(/\bexpected\b/g, "saved")
	.replace(/\bcurrent\b/g, "lowTtl");
for (const command of ["RecordTtlLowered", "RecordRampStep"] as const) {
	const ramping = command === "RecordRampStep";
	const script = [
		appendContext(command),
		compensation,
		read("StationAcknowledgement.smt2")
			.replace("@ramping", String(ramping))
			.replace("@ramp", String(rampIndex))
			.replace("@record", String(recordIndex)),
	].join("\n");
	strictEqual(solve(script), "unsat" + "\nsat".repeat(6), command);
	for (const [from, to] of [
		["(ite ramping after postTtl)", "expected"],
		["(+ nextVersion concurrent)", "nextVersion"],
		["(ite appended (+ current 1) current)", "current"],
		["(distinct (- flaggedAt 1) saved)", "false"],
		["(or ramping acknowledged)", ramping ? "acknowledged" : "appended"],
		["(distinct current expected)", "false"],
	] as const) {
		ok(script.includes(from), from);
		strictEqual(
			solve(script.replace(from, to)).split("\n")[0],
			"sat",
			command + from,
		);
	}
}
console.log(
	"Unacknowledged TTL and ramp appends suppress stale compensation at the reconciliation flag",
);

const cachePrefix = activityTransition.split("(push)")[0];
ok(cachePrefix);
const cacheProof =
	cachePrefix + read("AbortCache.smt2").replace("@skip", emit(skip));
strictEqual(solve(cacheProof), "unsat" + "\nsat".repeat(7));
for (const [from, to] of [
	["(ite inserted computed (select next key))", "computed"],
	["(not interrupted)", "true"],
	["(store stored key rival)", "(store stored key computed)"],
	["(store latest key computed)", "(store latest probe computed)"],
	["(distinct (- flaggedAt 1) expected)", "(distinct flaggedAt expected)"],
	["(not recorded)", "false"],
	["((_ is success) r) (let", "true (let"],
	["(preserved prefix stored)", "true"],
] as const) {
	ok(cacheProof.includes(from), from);
	strictEqual(solve(cacheProof.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Compensation follows the durable flag receipt through races, interruption and replay",
);
