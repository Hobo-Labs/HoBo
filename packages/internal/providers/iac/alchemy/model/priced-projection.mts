import { ok, strictEqual } from "node:assert/strict";
import { verifyCutover } from "./priced-cutover.mts";
import { read } from "./routing-syntax.mts";
import { stationProjection } from "./station-view.mts";
export function verifyPricedProjection(
	priced: string,
	baseline: string,
	routeContext: string,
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
		routeContext,
		baseline.slice(routeStart, routeEnd),
		claim,
	].join("\n");
	strictEqual(check(input), "unsat" + "\nsat".repeat(4));
	const source = read(
		"../../../../economics/routing/model/RankProjection.smt2",
	);
	const names = new Map([
		["rank", "prefixRank"],
		["digit", "route_pick"],
		["width", "route_width"],
		["appendDigit", "actor_appendDigit"],
	]);
	const encoding = ["packed", "fullRank", "recover"]
		.map((name) => {
			const line = source
				.split("\n")
				.find((l) => l.startsWith("(define-fun " + name + " "));
			ok(line, name);
			return line.replace(/\b\w+\b/g, (id) => names.get(id) ?? id);
		})
		.join("\n");
	const split = input.indexOf(
		"(push)",
		input.indexOf("(define-fun recordedAt"),
	);
	ok(split > 0);
	const operation = input
		.split("\n")
		.find((line) => line.startsWith("(define-fun actor_appendDigit "));
	ok(operation, "missing actor appendDigit");
	const parts = read("StationRank.smt2")
		.replace("@encoding", encoding)
		.replaceAll("@bounds", "(and (<= 0 route_pick) (< route_pick route_width))")
		.replaceAll(
			"@bridge",
			"(and (= decoded route_pick) (= actor_bestRank fullRank))",
		)
		.split("@station");
	const [decoder, replay] = parts;
	ok(decoder && replay && parts.length === 2);
	const arithmetic = [
		"(set-logic ALL)",
		operation,
		"(declare-const route_pick Int)",
		"(declare-const route_width Int)",
		"(declare-const actor_bestRank Int)",
		decoder,
	].join("\n");
	const projected = input.slice(0, split) + replay;
	for (const query of [arithmetic, projected])
		strictEqual(check(query), "unsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(= actor_bestRank fullRank)", "true"],
		["(< remainder stride)", "(<= remainder stride)"],
		[
			"(actor_appendDigit prefixRank route_width route_pick)",
			"(actor_appendDigit prefixRank route_width 0)",
		],
		["(recover actor_bestRank stride)", "(recover actor_bestRank 1)"],
		["(select route_ids decoded)", "(select route_ids 0)"],
		["(= plannedPath route_plannedPath)", "true"],
		["(= destination (select records to))", "true"],
	] as const) {
		const query = arithmetic.includes(from) ? arithmetic : projected;
		ok(query.includes(from), from);
		const end = query.indexOf("(check-sat)");
		ok(end > 0 && query.indexOf(from) < end);
		strictEqual(
			check(query.slice(0, end).replace(from, to) + "(check-sat)"),
			"sat",
			from,
		);
	}
	console.log(
		"An accepted station replays the destination decoded from the actor winning rank",
	);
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
