import { ok, strictEqual, throws } from "node:assert/strict";
import ts from "typescript";
import { verifyMemory } from "./cutover-memory.mts";
import { matcher, parse, read, translator } from "./routing-syntax.mts";

const policy = `
const DEFAULT_RAMP_PLAN=decodeProgressiveRampPlan([decodeRampWeightPercent($first),decodeRampWeightPercent($second),decodeRampWeightPercent($third),]);
export class StartCutoverPolicy extends Domain.Policy("StartCutoverPolicy",{from:TrafficRoute,on:[BudgetMigrationProposed],}){}
export const StartCutoverPolicyLive=StartCutoverPolicy.toLayer(Effect.gen(function*(){
 const runCutover=yield* ExecuteProgressiveCutover;
 return Effect.fn(function*({source,event,envelope}){
 yield* runCutover.start($key,{routeId:$routeId,proposalVersion:$proposalVersion,to:$to,rampPlan:DEFAULT_RAMP_PLAN,lowTtlSeconds:decodeTtlSeconds(requestedTtl(event.previousTtlSeconds)),previousTtlSeconds:$previousTtlSeconds,proposedAtMs:$proposedAtMs,});
 });
}));
export class StationRouting extends Domain.Model("StationRouting",{aggregates:[TrafficRoute,RoutingSignal],views:[TrafficRoutingView],policies:[StartCutoverPolicy],sagas:[ExecuteProgressiveCutover],},$description){}
export const StationRoutingHandlers=Layer.mergeAll(StartCutoverPolicyLive,ExecuteProgressiveCutoverLive);
`;
function compile(model: string) {
	const { match, capture } = matcher();
	function name(n: ts.Statement) {
		if (ts.isVariableStatement(n))
			return n.declarationList.declarations[0]?.name.getText();
		if (ts.isClassDeclaration(n) || ts.isFunctionDeclaration(n))
			return n.name?.getText();
		return undefined;
	}
	function bind(pattern: string, source: string) {
		const statements = parse(source).statements;
		for (const want of parse(pattern).statements) {
			const key = name(want);
			ok(key);
			const items = statements.filter((n) => name(n) === key);
			strictEqual(items.length, 1, key);
			const item = items[0];
			ok(item);
			match(want, item);
		}
	}
	bind(policy, model);
	bind(
		`export function requestedTtl(previousTtlSeconds){return $low;}
 export const decodeTtlSeconds=Schema.decodeSync(TtlSeconds);
 export const decodeProgressiveRampPlan=Schema.decodeSync(ProgressiveRampPlan);
 export const decodeRampWeightPercent=Schema.decodeSync(RampWeightPercent);`,
		read("../dist/domain/stations/ids.js"),
	);
	const emit = translator(
		new Map(
			Object.entries({
				"source.id": "route",
				"envelope.seq": "afterVersion",
				"event.to": "destination",
				"event.previousTtlSeconds": "ttl",
				"event.proposedAtMs": "stamp",
				previousTtlSeconds: "ttl",
				"30": "30",
				"1": "1",
			}),
		),
	);
	return read("PricedCutover.smt2").replace(/@(\w+)/g, (_, field: string) => {
		const node = capture.get("$" + field);
		ok(node, field);
		if (["first", "second", "third"].includes(field)) {
			ok(ts.isNumericLiteral(node) && /^\d+$/.test(node.text));
			return node.text;
		}
		return emit(node);
	});
}
export function verifyCutover(
	projection: string,
	check: (script: string) => string,
) {
	const model = read("../dist/domain/stations/model.js");
	const cut = projection.indexOf(
		"(push)",
		projection.indexOf("(define-fun recordedAt"),
	);
	ok(cut > 0);
	const script = projection.slice(0, cut) + compile(model);
	strictEqual(check(script), "unsat" + "\nsat".repeat(4));
	verifyMemory(script, check);
	for (const [from, to] of [
		["(and accepted policyDelivered)", "policyDelivered"],
		["sagaRoute () Int route", "sagaRoute () Int (+ route 1)"],
		["sagaVersion () Int afterVersion", "sagaVersion () Int version"],
		["sagaTarget () Target destination", "sagaTarget () Target current"],
		["sagaTime () Int stamp", "sagaTime () Int 0"],
		["(= plannedPath route_plannedPath)", "true"],
		["(assert provedPrice)", ""],
		["(ite (> ttl 30) 30 (- ttl 1))", "ttl"],
		["stepTwo () Int 50", "stepTwo () Int stepOne"],
		["stepThree () Int 100", "stepThree () Int 99"],
	] as const) {
		const mutated = script.replace(from, to);
		ok(mutated !== script, from);
		strictEqual(check(mutated).split("\n")[0], "sat", from);
	}
	for (const from of [
		"on: [BudgetMigrationProposed]",
		"policies: [StartCutoverPolicy]",
		"sagas: [ExecuteProgressiveCutover]",
		"yield* ExecuteProgressiveCutover",
		"Layer.mergeAll(StartCutoverPolicyLive,",
	]) {
		ok(model.includes(from), from);
		throws(
			() =>
				compile(
					model.replace(
						from,
						from.replace(
							/BudgetMigrationProposed|StartCutoverPolicyLive|StartCutoverPolicy|ExecuteProgressiveCutover/,
							"Other",
						),
					),
				),
			{ code: "ERR_ASSERTION" },
		);
	}
	console.log(
		"Priced proposals start cutover on the selected target with the accepted version, TTL and increasing ramp",
	);
}
