import { ok, strictEqual } from "node:assert/strict";
import { verifyCutover } from "./priced-cutover.mts";
import { read } from "./routing-syntax.mts";
import { stationProjection } from "./station-view.mts";
export function verifyPricedProjection(
	priced: string,
	baseline: string,
	check: (input: string) => string,
) {
	const priceEnd = priced.indexOf(
		"(push)",
		priced.indexOf("(assert provedPrice)"),
	);
	const routeStart = baseline.indexOf("(declare-const priorPath Int)");
	const routeEnd = baseline.indexOf(
		"(push)",
		baseline.indexOf("(define-fun eligibleCall"),
	);
	ok(priceEnd > 0 && routeStart > 0 && routeEnd > routeStart);
	const { guard, fields } = stationProjection("BudgetMigrationProposed");
	const bindings = new Map([
		["incumbent", "current"],
		["to", "destination"],
		["incomingProposal", "stamp"],
	]);
	const claim = read("PricedProjection.smt2").replace(
		/@(\w+)/g,
		(_, key: string) => {
			if (key === "guard") return guard;
			const field = fields.get(key);
			ok(field, key);
			return bindings.get(field) ?? field;
		},
	);
	const input = [
		priced
			.slice(0, priceEnd)
			.replaceAll(/\bcurrent\b/g, "hasExpected")
			.replaceAll(/\btarget\b/g, "hasDestination"),
		baseline.slice(routeStart, routeEnd),
		claim,
	].join("\n");
	strictEqual(check(input), "unsat" + "\nsat".repeat(4));
	verifyCutover(input, check);
	for (const [from, to] of [
		["(assert provedPrice)", ""],
		["(= plannedPath route_plannedPath)", "true"],
		["(= destination (select records to))", "true"],
		["(= expected (select records expectedKey))", "true"],
		["(= actor_evidence evidence)", "true"],
		["(= actor_revision revision)", "true"],
		["(= actor_observed now)", "true"],
		["(= actor_until expires)", "true"],
		[
			"(define-fun migrated () Target destination)",
			"(define-fun migrated () Target current)",
		],
		[
			"(define-fun recordedAt () Int stamp)",
			"(define-fun recordedAt () Int 0)",
		],
		["(ite applies 2 phase)", "phase"],
		["(not (and (distinct phase 1) (distinct phase 4)))", "(= phase 1)"],
	] as const) {
		ok(input.includes(from), from);
		strictEqual(check(input.replace(from, to)).split("\n")[0], "sat", from);
	}
	console.log(
		"Accepted priced routes replay with their exact incumbent, selected challenger and proposal time",
	);
}
