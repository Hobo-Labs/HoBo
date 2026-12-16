import { ok } from "node:assert/strict";
import {
	addDecimal as add,
	compareDecimal as cmp,
	type Decimal,
	formatDecimal as fmt,
	maxDecimal as max,
	minDecimal as min,
	multiplyDecimal as mul,
	subtractDecimal as sub,
	DECIMAL_ZERO as zero,
} from "../dist/decimal.js";
import type { ComparisonRequest, Grant, ProviderOffer } from "../dist/index.js";
import { amount, incrementalRate } from "../dist/rates.js";
import { convertUnits } from "../dist/settlement.js";
import { decimal, equal, type Solver, windowAt } from "./terms.mts";

export function exhausted(
	r: ComparisonRequest,
	o: ProviderOffer,
	usage: Map<string, string>,
	p: Solver,
) {
	const needs = new Map<string, Decimal>();
	for (const item of r.usage) {
		const rate = o.rates.find((x) => x.dimension === item.dimension);
		ok(rate);
		if (rate.settlement === "cash") continue;
		const q = convertUnits(item.quantity, item.unit, rate.unit);
		ok(q);
		let v = incrementalRate(rate, amount(q));
		for (const a of rate.adjustments ?? []) {
			if (!windowAt(a, r.at)) continue;
			if (a.dimension !== undefined) {
				const measured = r.usage.find((u) => u.dimension === a.dimension);
				ok(measured && a.threshold !== undefined);
				if (cmp(amount(measured.quantity), amount(a.threshold)) < 0) continue;
			}
			v = max(
				amount(a.minimum),
				sub(mul(v, amount(a.factor)), amount(a.deduction)),
			);
			if (a.maximum !== undefined) v = min(v, amount(a.maximum));
		}
		needs.set(rate.settlement, add(needs.get(rate.settlement) ?? zero, v));
	}
	for (const [asset, value] of usage) {
		const n = needs.get(asset);
		ok(n);
		p.check(
			"funding replay demand",
			`(not ${equal(value, decimal(fmt(n)))})`,
			"unsat",
		);
	}
	function grants(list: Grant[] = [], out = new Map<string, Decimal>()) {
		for (const g of list)
			if (windowAt(g, r.at))
				out.set(g.asset, add(out.get(g.asset) ?? zero, amount(g.amount)));
		return out;
	}
	grants(o.reserves, needs);
	const keys = [...needs.keys()];
	function reduce(row: Decimal[], credit: Map<string, Decimal>) {
		return row.map((v, i) => {
			const key = keys[i];
			ok(key !== undefined);
			return max(zero, sub(v, credit.get(key) ?? zero));
		});
	}
	function unpaid(row: Decimal[]) {
		return row.some((v) => v.coefficient > 0n);
	}
	const initial = reduce([...needs.values()], grants(o.balances));
	const frontier = new Map([[JSON.stringify(initial.map(fmt)), initial]]);
	let left = 100000;
	for (const b of o.bundles ?? []) {
		if (!windowAt(b, r.at)) continue;
		let pending = [...frontier.values()].filter(unpaid);
		let index = 0;
		for (let prior = b.purchased; pending.length && prior < b.limit; prior++) {
			left -= pending.length;
			if (left < 0) return true;
			while ((b.stages[index + 1]?.after ?? Infinity) <= prior) index++;
			const stage = b.stages[index];
			ok(stage);
			left -= stage.rewards.length;
			if (left < 0) return true;
			const credits = grants(stage.rewards);
			pending = pending
				.map((row) => {
					const target = reduce(row, credits);
					frontier.set(JSON.stringify(target.map(fmt)), target);
					return target;
				})
				.filter(unpaid);
		}
	}
	return false;
}
