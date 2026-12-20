import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	dispatchContext,
	settlementContext,
} from "../../../../../engine/model/mailbox.mts";
import {
	scoreBinding,
	stationPrice,
} from "../../../../../engine/model/price-port.mts";
import { verifySimulation } from "../../../../economics/routing/model/check-simulation.mts";
import { verifyPricedProjection } from "./priced-projection.mts";
import { matcher, parse, read, translator } from "./routing-syntax.mts";

const { match, capture } = matcher();
match(
	parse(`import * as Effect from "effect/Effect";
import { decodeEpochMs, NonEmptyReason, TrafficRouteId, } from "./ids.js";
import { StationRoutingApi } from "./model.js";
export const stationRoutingPort=Effect.gen(function*(){
const client=yield* StationRoutingApi.clientInProcess;
const run=Effect.runPromiseWith(yield* Effect.context());
return(routeId,bindings,now)=>{
const aggregateId=TrafficRouteId.make(routeId);
const targets=structuredClone(new Map(bindings));
return async(action)=>{
const {revision,evidence}=action;
const refused={revision,evidence,outcome:"refused"};
const demands=action.network.demands,d=demands[0];
const baseline=action.plan.scenarios[0];
const assignment=baseline?.routes[0];
if($invalid)return refused;
const endpoint=(id)=>d.paths.find((p)=>$hit)?.hops.at($offset);
const current=endpoint($old),next=endpoint($next);
const expectedIncumbent=current&&targets.get($currentKey);
const to=next&&targets.get($newKey);
const at=now();
if($unavailable)return refused;
const outcome=await run(client.ProposeBudgetMigration({
aggregateId,to,expectedIncumbent,preconditionsMet:true,
nowMs:decodeEpochMs($millis),
reason:NonEmptyReason.make(\`network revision \${revision}\`),
}).pipe(Effect.as("submitted"),Effect.catchTag([
"CutoverPreconditionRefused","CutoverCooldownActive","CutoverFlipLimitExceeded",
],()=>Effect.succeed("refused"))));
return {revision,evidence,outcome};
};
};
});`),
	parse(read("../dist/domain/stations/routing-action.js")),
);
const emit = translator(
	new Map(
		Object.entries({
			"action.fleetId": "fleet",
			routeId: "route",
			"demands.length": "count",
			"1": "1",
			d: "demand",
			"d.writer": "writer",
			"d.incumbent": "incumbent",
			"baseline?.served": "served",
			"baseline.routes.length": "routes",
			assignment: "assignment",
			"assignment.demand": "assigned",
			"d.id": "requested",
			expectedIncumbent: "current",
			to: "target",
			"Number.isSafeInteger(at)": "safe",
			at: "at",
			"action.network.now": "now",
			"action.expires": "expires",
			"1000": "1000",
		}),
	),
);
const endpointEmit = translator(
	new Map(
		Object.entries({
			"p.id": "pathId",
			id: "lookup",
			"-1": "(- 1)",
			"d.incumbent": "priorPath",
			"assignment.path": "plannedPath",
			current: "old",
			next: "next",
		}),
	),
);
const endpointTerms = read("StationEndpoints.smt2").replace(
	/@(\w+)/g,
	(_, id: string) => {
		const node = capture.get(`$${id}`);
		ok(node, id);
		capture.delete(`$${id}`);
		return endpointEmit(node);
	},
);
const definitions = [...capture]
	.map(
		([key, node]) =>
			`(define-fun ${key.slice(1)} () ${key === "$millis" ? "Int" : "Bool"} ${emit(node)})`,
	)
	.join("\n");
const script = read("StationPort.smt2").replace("; compiled", definitions);
const check = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(check(script), "sat\nunsat\nsat\nsat\nsat");
for (const term of [
	"(distinct fleet route)",
	"(distinct count 1)",
	"(distinct assigned requested)",
	"(not current)",
	"(not target)",
	"(not safe)",
	"(< at now)",
	"(>= at expires)",
	"(* at 1000)",
]) {
	ok(definitions.includes(term), term);
	strictEqual(
		check(script.replace(term, term.startsWith("(*") ? "at" : "false")).split(
			"\n",
		)[1],
		"sat",
		term,
	);
}
console.log(
	"Station proposal admission, receipt binding and exact epoch conversion checked",
);
const endpoints =
	script
		.slice(0, script.indexOf("(check-sat)"))
		.replace("QF_LIA", "QF_AUFLIA") + endpointTerms;
strictEqual(
	check(endpoints),
	"sat\nunsat\nsat\nunsat\nsat\nsat\nsat\nsat\nsat\nunsat\nunsat\nsat",
);
for (const [from, to, index] of [
	["(= pathId lookup)", "true", 1],
	[
		"(store previousRows pathId index)",
		"(store previousRows lookup index)",
		10,
	],
	["(>= (select previousRows pathId) 0)", "false", 10],
	["(store previousRows pathId index)", "previousRows", 10],
	["(ite found first index)", "index", 1],
	["(bound position)", "(bound index)", 1],
	["(or found hit)", "hit", 1],
	["(ite seen (bound position) 0)", "(bound position)", 1],
	["(lastHop (rowOf path))", "(lastHop path)", 3],
	["(>= (rowOf path) 0)", "(> (rowOf path) 0)", 3],
	["(> (select lengths row) 0)", "true", 3],
	["(ite (existsPath path)", "(ite true", 3],
	["(+ (select lengths row) (- 1))", "0", 3],
	["(endpoint priorPath)", "(endpoint plannedPath)", 3],
	["(endpoint plannedPath)", "(endpoint priorPath)", 3],
	["(select bindings old)", "(select bindings next)", 3],
	["(select bindings next)", "(select bindings old)", 3],
	["(= old 0)", "false", 3],
	["(= next 0)", "false", 3],
] as const)
	strictEqual(
		check(endpoints.replace(from, to)).split("\n")[index],
		"sat",
		from,
	);
export function verifySubmission(decisions: string, targets: string) {
	const endpoint = script
		.slice(script.indexOf("(declare-const"), script.indexOf("(check-sat)"))
		.replaceAll(/\bincumbent\b/g, "hasRoute");
	const journal = read("../../../../../engine/model/JournalPort.smt2")
		.replaceAll(/\bphase\b/g, "journalPhase")
		.replaceAll(/\bstamp\b/g, "journalStamp");
	const joined = [
		decisions,
		endpoint,
		journal,
		read("StationSubmission.smt2"),
	].join("\n");
	strictEqual(
		check(joined),
		"unsat\nsat\nsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat\nsat",
	);
	for (const [from, to] of [
		["(= r (rev s))", "true"],
		["(= e (token s))", "true"],
		["(= (journalPhase s) 2) (= r", "true (= r"],
		["(> r (rev s))", "(>= r (rev s))"],
		["(advance s false false revision now evidence false)", "s"],
		["(ite observe t (journalStamp s))", "t"],
	] as const)
		strictEqual(check(joined.replace(from, to)).split("\n")[6], "sat", from);
	for (const [from, to] of [
		["(and propose delivered)", "propose"],
		["(and ran acknowledged)", "ran"],
		["(and answered (not accepted))", "answered"],
		["(and refused settleDelivered)", "refused"],
		["revision now evidence false)", "revision now evidence true)"],
		["(and released settleAck)", "released"],
		["(= stamp millis)", "true"],
		["(= supplied true)", "true"],
		["(ite accepted (+ version 1) version)", "version"],
	] as const)
		strictEqual(check(joined.replace(from, to)).split("\n")[0], "sat", from);
	console.log(
		"Compiled station admission, proposal decision and journal settlement agree across lost acknowledgements",
	);
	const prelude = joined.split("(push)")[0];
	ok(prelude);
	ok(prelude.includes("(define-fun afterJournal"));
	const raceStart = settlementContext.indexOf(
		"(declare-const journal_prior Row)",
	);
	ok(raceStart > 0);
	function withActor(journalModel: string, claim: string) {
		const source =
			dispatchContext
				.replaceAll(/\bprior\b/g, "solverPrior")
				.replace("(set-logic ALL)", "") +
			"\n" +
			journalModel
				.replaceAll(/\bphase\b/g, "journalPhase")
				.replaceAll(/\bstamp\b/g, "journalStamp");
		const names = new Set(
			Array.from(
				source.matchAll(/\((?:define-fun|declare-const) (\w+)\b/g),
				(m) => m[1],
			),
		);
		for (const id of ["point", "cash", "delay", "risk"]) names.add(id);
		return [
			prelude,
			source.replace(/\b\w+\b/g, (x) => (names.has(x) ? "actor_" + x : x)),
			read(claim),
		].join("\n");
	}
	const race = withActor(
		settlementContext.slice(raceStart),
		"StationRace.smt2",
	);
	strictEqual(check(race), "unsat" + "\nsat".repeat(6));
	const callStart = race.indexOf("(assert actor_called)");
	const claimStart = race.indexOf("(push)", callStart);
	ok(callStart > 0 && claimStart > callStart);
	const context = race.slice(0, claimStart);
	ok(context.includes("(assert actor_called)"));
	const expiryPremise = "(<= expires (+ sample age 1))";
	strictEqual(context.split(expiryPremise).length, 2);
	const fresh =
		context.replace(expiryPremise, "true") + read("StationFreshness.smt2");
	strictEqual(check(fresh), "unsat\nsat\nsat\nsat\nsat");
	for (const term of [
		"(= sample actor_probeTime)",
		"(= age actor_maxAge)",
		"(= actor_observed now)",
		"(= actor_until expires)",
		"(= stamp millis)",
		"(>= at expires)",
		"(< at now)",
		"(<= actor_until actor_cutoff)",
	]) {
		ok(fresh.includes(term), term);
		strictEqual(
			check(
				fresh.replace(
					term,
					term.startsWith("(>=") || term.startsWith("(< ") ? "false" : "true",
				),
			).split("\n")[0],
			"sat",
			term,
		);
	}
	console.log(
		"Actor dispatch establishes the station expiry premise and the accepted stamp lies inside every resource window",
	);
	const scores = scoreBinding("actor_", "price_", "actor_called");
	const priced = [
		context,
		stationPrice(),
		read("StationPrice.smt2").replace("@scoreBinding", scores),
	].join("\n");
	strictEqual(check(priced), "unsat" + "\nsat".repeat(4));
	const priceOnly = priced
		.replace(scores, "true")
		.replace("(and ranked price_winnerFeasible", "(and price_winnerFeasible");
	strictEqual(check(priceOnly), "unsat" + "\nsat".repeat(4));
	strictEqual(
		check(priceOnly.replace("(<= selectedRisk rivalRisk)", "true")).split(
			"\n",
		)[0],
		"sat",
	);
	for (const field of [
		"rivalFeasible",
		"selectedCost",
		"selectedPeak",
		"selectedRisk",
		"rivalCost",
		"rivalPeak",
		"rivalRisk",
		"objective",
	]) {
		const start = "(= price_" + field + " ";
		ok(scores.includes(start));
		const inverted = scores.replace(start, "(distinct price_" + field + " ");
		strictEqual(
			check(priced.replace(scores, inverted)).split("\n")[0],
			"sat",
			field,
		);
	}
	for (const [from, to] of [
		["(assert provedPrice)", ""],
		["(= actor_revision revision)", "true"],
		["(= actor_observed now)", "true"],
		["(= actor_evidence evidence)", "true"],
		["(= stamp millis)", "true"],
		["(= actor_until expires)", "true"],
		["(<= 0 selected_eventBill ceilingMicros)", "true"],
		["(* 10000 price_ceilingMicros)", "(* 9999 price_ceilingMicros)"],
		["(* 10000000000 price_wire_amount)", "(* 9999999999 price_wire_amount)"],
		["(> price_selected_weight 0)", "(>= price_selected_weight 0)"],
		[
			"(< price_selected_eventBill price_ceilingMicros)",
			"(<= price_selected_eventBill price_ceilingMicros)",
		],
		["(= fundingCost offer_evidenceCash)", "true"],
		[
			"(= price_winnerFeasible (actor_feasible actor_bestRank actor_exact))\n  (= price_rivalFeasible",
			"(distinct price_winnerFeasible (actor_feasible actor_bestRank actor_exact))\n  (= price_rivalFeasible",
		],
		[
			"(<= price_selectedRisk price_rivalRisk)",
			"(< price_selectedRisk price_rivalRisk)",
		],
		["(* selected_weight selected_eventBill)", "0"],
		["(* selected_mass selected_fixed)", "0"],
		["(+ selected_mass selected_weight)", "selected_mass"],
		[
			"(not actor_done)) (= actor_lastRow afterJournal)",
			"true) (= actor_lastRow afterJournal)",
		],
	] as const) {
		ok(priced.includes(from), from);
		strictEqual(check(priced.replace(from, to)).split("\n")[0], "sat", from);
	}
	console.log(
		"Station acceptance retains the funded optimum and the quote identity across lost replies and competing settlements",
	);
	for (const [from, to] of [
		["(assert actor_called)", "(assert actor_dispatch)"],
		["(= actor_revision revision)", "true"],
		["(= actor_evidence evidence)", "true"],
		["(= actor_returned answered)", "true"],
		["(= actor_deliverLast settleDelivered)", "true"],
		["(= actor_acknowledgeLast settleAck)", "true"],
		["(ite submitted 3 2)", "2"],
		[
			"(and refused settleDelivered (not actor_done))",
			"(and refused settleDelivered)",
		],
		["(advance actor_lastRow true", "(advance actor_stored true"],
	] as const) {
		ok(race.includes(from), from);
		strictEqual(check(race.replace(from, to)).split("\n")[0], "sat", from);
	}
	console.log(
		"Station submissions and refusals agree with actual journal ownership across competing settlements",
	);

	const journalDispatch = read(
		"../../../../../engine/model/JournalDispatch.smt2",
	).split("(check-sat)")[0];
	ok(journalDispatch);
	const bridge = withActor(journalDispatch, "ActorSubmission.smt2");
	strictEqual(check(bridge), "unsat" + "\nsat".repeat(5));
	for (const [from, to] of [
		["(+ 1 (position actor_prior))", "(position actor_prior)"],
		["(= actor_revision revision)", "true"],
		["(= actor_evidence evidence)", "true"],
		["(= actor_writer writer)", "true"],
		["(= actor_until expires)", "true"],
		["(= actor_observed now)", "true"],
		["(= actor_returned answered)", "true"],
		[
			"actor_matchesRevision actor_matchesEvidence (= actor_result",
			"true actor_matchesEvidence (= actor_result",
		],
		["actor_matchesEvidence (= actor_result", "true (= actor_result"],
		["(ite submitted 3 2)", "(ite submitted 1 2)"],
		["(= actor_deliverLast settleDelivered)", "true"],
		["(= actor_acknowledgeLast settleAck)", "true"],
		[
			"(actor_le actor_f actor_rival) (<= (actor_value actor_chosen) (actor_value actor_f))",
			"true",
		],
	] as const)
		strictEqual(check(bridge.replace(from, to)).split("\n")[0], "sat", from);
	console.log(
		"Optimal actor dispatch and compiled station replies agree on journal evidence, phase and settlement",
	);
	const section = (from: string, until: string) => {
		const begin = endpointTerms.indexOf(from);
		const end = endpointTerms.indexOf(until, begin);
		ok(begin >= 0 && end > begin, from);
		return endpointTerms.slice(begin, end);
	};
	const paths = [
		section("(declare-const priorPath", "(declare-const pathId"),
		section("(declare-const lengths", "(define-fun matches"),
		section("(define-fun lastHop", "(define-fun bound"),
		section("(declare-const rows", "(check-sat)"),
	]
		.join("\n")
		.replaceAll(/\bcurrent\b/g, "hasExpected")
		.replaceAll(/\btarget\b/g, "hasDestination")
		.replaceAll(/\bexpected\b/g, "expectedKey")
		.replaceAll(/\bnext\b/g, "selectedHop");
	const command = targets.slice(
		targets.indexOf("(declare-datatype Target"),
		targets.indexOf("(define-fun bound "),
	);
	const identities = [
		bridge
			.slice(
				0,
				bridge.indexOf("(push)", bridge.indexOf("(assert actor_dispatch)")),
			)
			.replaceAll(/\bcurrent\b/g, "hasExpected")
			.replaceAll(/\btarget\b/g, "hasDestination"),
		paths,
		command,
		read("EndpointSubmission.smt2"),
	].join("\n");
	strictEqual(check(identities), "unsat" + "\nsat".repeat(5));
	for (const [from, to] of [
		["(= expected (select records expectedKey))", "true"],
		["(= destination (select records to))", "true"],
		["(= incumbent (identical current expected))", "true"],
		["(= same (identical current destination))", "true"],
		["(select bindings old)", "(select bindings selectedHop)"],
		["(select bindings selectedHop)", "(select bindings old)"],
		["(endpoint priorPath)", "(endpoint plannedPath)"],
		["(endpoint plannedPath)", "(endpoint priorPath)"],
		["(= hasExpected (distinct expectedKey 0))", "true"],
		["(= hasDestination (distinct to 0))", "true"],
		["(= (backend left) (backend right))", "true"],
		["(= (provider left) (provider right))", "true"],
	] as const)
		strictEqual(
			check(identities.replace(from, to)).split("\n")[0],
			"sat",
			from,
		);
	console.log(
		"Actor submission preserves the prior and selected endpoint identities through the station decision",
	);
	const { baselineProjection, baselineRank } = verifySimulation();
	const projection = baselineProjection
		.slice(0, baselineProjection.indexOf("(check-sat)"))
		.replace("(set-logic ALL)", "");
	const registers = new Set(
		Array.from(
			projection.matchAll(/\((?:define-fun|declare-const) (\w+)\b/g),
			(m) => m[1],
		),
	);
	const routeContext = [
		baselineRank,
		projection.replace(/\b\w+\b/g, (x) =>
			registers.has(x) ? `route_${x}` : x,
		),
	].join("\n");
	const baseline = [
		"(set-logic ALL)",
		routeContext,
		identities
			.slice(
				0,
				identities.indexOf(
					"(push)",
					identities.indexOf("(declare-const records"),
				),
			)
			.replace("(set-logic ALL)", "")
			.replace(
				"(declare-const rows (Array Int Int))",
				`(declare-const otherRows (Array Int Int))
(define-fun rows () (Array Int Int) (store otherRows (select route_ids route_pick) route_pick))`,
			),
		read("BaselineSubmission.smt2"),
	].join("\n");
	strictEqual(check(baseline), `unsat${"\nsat".repeat(6)}`);
	verifyPricedProjection(priced, baseline, routeContext, check);
	for (const [from, to] of [
		["(store otherRows (select route_ids route_pick) route_pick)", "otherRows"],
		["(= actor_bestRank (encodeFirst route_pick stride rest))", "true"],
		["(= actor_exact (* route_width stride))", "true"],
		["(winningSlot actor_bestRank stride)", "0"],
		["(select route_ids winningIndex)", "(select route_ids 0)"],
		["(= served route_displayed)", "true"],
		["(= routes route_routeCount)", "true"],
		["(= requested route_demandKey)", "true"],
		["(= assigned route_assigned)", "true"],
		["(= plannedPath route_plannedPath)", "true"],
		["(and route_terminal (= count 1)", "(and true (= count 1)"],
		["(select route_ids route_position)", "(select route_ids 0)"],
		["(= destination (select records to))", "true"],
		["(= incumbent (identical current expected))", "true"],
		["(= same (identical current destination))", "true"],
	] as const)
		strictEqual(check(baseline.replace(from, to)).split("\n")[0], "sat", from);
	console.log(
		"A single demand reaches the station with its exact baseline assignment and endpoint",
	);
}
