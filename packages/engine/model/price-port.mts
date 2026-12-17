import { ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";

const definition = readFileSync(
	new URL("PriceGuarantee.smt2", import.meta.url),
	"utf8",
);
const signature = definition.split(")) Bool")[0];
ok(signature);
const fields = Array.from(
	(signature + ")").matchAll(/\((\w+) (Bool|Int|Real)\)/g),
	(m) => {
		const [, name, type] = m;
		ok(name && type);
		return { name, type };
	},
);
strictEqual(fields.length, 28);
function apply(bind: (name: string) => string) {
	return (
		definition +
		"\n(define-fun provedPrice () Bool (priceGuarantee " +
		fields.map(({ name }) => bind(name)).join(" ") +
		"))\n"
	);
}
export function scoreBinding(prefix: string, price: string, trigger: string) {
	const rows = [
		["winnerFeasible", "(feasible bestRank exact)"],
		["rivalFeasible", "(feasible rank exact)"],
		["selectedCost", "(cash chosen)"],
		["selectedPeak", "(delay chosen)"],
		["selectedRisk", "(risk chosen)"],
		["rivalCost", "(cash rival)"],
		["rivalPeak", "(delay rival)"],
		["rivalRisk", "(risk rival)"],
	] as const;
	const equalities = rows.map(
		([name, term]) =>
			"(= " +
			price +
			name +
			" " +
			term.replace(/\w+/g, (id) => prefix + id) +
			")",
	);
	if (price || prefix)
		equalities.push("(= " + price + "objective " + prefix + "objective)");
	return "(=> " + trigger + " (and " + equalities.join(" ") + "))";
}
function engineContract(trigger: string) {
	return (
		apply((name) =>
			name === "called" ? trigger : name === "unitFactor" ? "@places" : name,
		) +
		"(define-fun boundScore () Bool " +
		scoreBinding("", "", trigger) +
		")\n"
	);
}
export const enginePrice = engineContract("called");
export const reservationPrice = engineContract("attemptedReservation");
export function stationPrice() {
	const shared = new Set(["called", "revision", "observed"]);
	return (
		fields
			.filter(({ name }) => !shared.has(name))
			.map(({ name, type }) => `(declare-const price_${name} ${type})`)
			.join("\n") +
		"\n" +
		apply((name) => (shared.has(name) ? "actor_" : "price_") + name)
	);
}
