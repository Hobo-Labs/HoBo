import { parseAmount } from "./_generated/cue/data_models/parse.js";
import type {
	CommercialPlan,
	CommercialRule,
	Posting,
	Predicate,
	Valuation,
} from "./_generated/cue/data_models/types.js";
import {
	addDecimal as add,
	compareDecimal as cmp,
	convertedCash,
	type Decimal,
	divideDecimal,
	formatDecimal as fmt,
	maxDecimal as max,
	minDecimal as min,
	multiplyDecimal as mul,
	negateDecimal,
	subtractDecimal as sub,
	DECIMAL_ZERO as zero,
} from "./decimal.js";
import { accrue, active, amounts } from "./funding.js";
import { rebateDue, validAt } from "./kernel.js";
import { bounded, quantize } from "./measurement.js";
import { amount, incrementalRate } from "./rates.js";

function requireValue(values: Map<string, Decimal>, name: string) {
	const value = values.get(name);
	if (!value) throw new RangeError(`unknown value: ${name}`);
	return value;
}

export function journal(plan: CommercialPlan, currency: string) {
	const lots = (plan.balances ?? []).map((grant) => ({
		account: grant.asset,
		starts: grant.starts ?? 0,
		expires: grant.expires ?? Number.MAX_SAFE_INTEGER,
		remaining: amount(grant.amount),
	}));
	if (lots.some((lot) => lot.expires <= lot.starts))
		throw new RangeError("empty grant window");
	const tariffs = new Map(
		(plan.tariffs ?? []).map((rate) => [rate.dimension, rate]),
	);
	const variables = new Map<string, Decimal>();
	const counts = new Map<string, Decimal>();
	const paid = new Map<string, Decimal>();
	const lines = new Map<string, Decimal>();
	const entries: {
		at: number;
		rule: string;
		kind: Posting["kind"];
		account: string;
		amount: string;
		currency?: string;
		converted?: string;
	}[] = [];
	let at = 0;
	let meters = new Map<string, Decimal>();
	let total = zero;
	let high = zero;
	let subtotal = zero;

	function balances() {
		const assets = new Map<string, Decimal>();
		for (const lot of lots)
			if (validAt(BigInt(at), BigInt(lot.starts), BigInt(lot.expires)))
				accrue(assets, lot.account, lot.remaining);
		return assets;
	}

	function read(ref: string): Decimal {
		if (ref === "subtotal") return subtotal;
		if (ref === "total") return total;
		if (ref === "at") return amount(String(at));
		const colon = ref.indexOf(":");
		const key = ref.slice(colon + 1);
		if (colon < 0) return amount(parseAmount(ref));
		if (!key) throw new RangeError("empty reference");
		switch (ref.slice(0, colon)) {
			case "meter":
				return requireValue(meters, key);
			case "balance":
				return balances().get(key) ?? zero;
			case "count":
				return counts.get(key) ?? zero;
			case "line":
				return lines.get(key) ?? zero;
			case "paid":
				return paid.get(key) ?? zero;
			case "var":
				return requireValue(variables, key);
			default:
				throw new RangeError(`unknown reference ${ref}`);
		}
	}

	function matches(conditions: Predicate[] = []) {
		return conditions.every((test) => {
			const order = cmp(read(test.left), read(test.right));
			return {
				lt: order < 0,
				le: order <= 0,
				eq: order === 0,
				ne: order !== 0,
				ge: order >= 0,
				gt: order > 0,
			}[test.relation];
		});
	}

	function value(spec: Valuation) {
		let result = read(spec.quantity);
		let delta = 0n;
		if (spec.tariff !== undefined) {
			const rate = tariffs.get(spec.tariff);
			if (!rate || rate.adjustments?.length)
				throw new RangeError(
					"expected a named base tariff without adjustments",
				);
			if (result.coefficient < 0n)
				throw new RangeError("negative metered usage");
			result = incrementalRate(
				{
					...rate,
					baseline:
						spec.baseline === undefined
							? rate.baseline
							: fmt(read(spec.baseline)),
				},
				result,
			);
			delta = result.coefficient;
		} else if (spec.baseline !== undefined)
			throw new RangeError("baseline requires a tariff");
		if (spec.price !== undefined)
			result = bounded(mul(result, read(spec.price)));
		if (spec.per !== undefined) {
			const per = read(spec.per);
			if (per.coefficient <= 0n)
				throw new RangeError("nonpositive denominator");
			const quotient = divideDecimal(result, per);
			if (!quotient) throw new RangeError("undefined quantity ratio");
			result = quotient;
		}
		if (spec.deduct !== undefined) result = sub(result, read(spec.deduct));
		if (spec.minimum !== undefined) result = max(result, read(spec.minimum));
		if (spec.maximum !== undefined) {
			const hi = read(spec.maximum);
			if (spec.minimum !== undefined && cmp(read(spec.minimum), hi) > 0)
				throw new RangeError("inverted valuation limits");
			result = min(result, hi);
		}
		return { amount: quantize(result, spec), delta };
	}

	function post(rule: string, posting: Posting) {
		const { account, exchange, lifetime } = posting;
		const assessed = value(posting.value);
		const reverse =
			posting.kind === "charge" &&
			rebateDue(assessed.delta, assessed.amount.coefficient);
		const kind = reverse ? "refund" : posting.kind;
		const quantity = reverse ? negateDecimal(assessed.amount) : assessed.amount;
		if (quantity.coefficient < 0n && kind !== "set")
			throw new RangeError(
				"negative posting requires an explicit reverse flow",
			);
		if (kind !== "credit" && lifetime !== undefined)
			throw new RangeError("only credits can expire");
		if (
			kind !== "charge" &&
			kind !== "refund" &&
			(exchange !== undefined || posting.currency !== undefined)
		)
			throw new RangeError("exchange requires a cash posting");
		const entry = { at, rule, account, kind, amount: fmt(quantity) };
		if (kind === "set") variables.set(account, quantity);
		else if (kind === "credit") {
			lots.push({
				account,
				starts: at,
				expires:
					lifetime === undefined ? Number.MAX_SAFE_INTEGER : at + lifetime,
				remaining: quantity,
			});
		} else if (kind === "debit") {
			let due = quantity;
			for (const lot of lots.sort((a, b) =>
				a.expires === b.expires ? 0 : a.expires - b.expires,
			)) {
				if (
					lot.account !== account ||
					!validAt(BigInt(at), BigInt(lot.starts), BigInt(lot.expires))
				)
					continue;
				const spent = min(lot.remaining, due);
				lot.remaining = sub(lot.remaining, spent);
				due = sub(due, spent);
				if (due.coefficient === 0n) break;
			}
			if (due.coefficient > 0n) return false;
		} else {
			const source = posting.currency ?? currency;
			if ((source !== currency) !== (exchange !== undefined))
				throw new RangeError("require exchange exactly for foreign currency");
			const fx = read(exchange ?? "1");
			if (fx.coefficient <= 0n) throw new RangeError("invalid FX rate");
			const cash = bounded(convertedCash(quantity, fx, kind));
			total = bounded(add(total, cash));
			subtotal = bounded(add(subtotal, cash));
			accrue(lines, account, cash);
			accrue(paid, account, cash);
			entries.push({ ...entry, currency: source, converted: fmt(cash) });
			return true;
		}
		entries.push(entry);
		return true;
	}

	function eligible(rule: CommercialRule) {
		if (!active(rule, at)) return false;
		if (
			rule.cycleSeconds !== undefined &&
			(at - (rule.starts ?? 0)) % rule.cycleSeconds >= (rule.activeSeconds ?? 0)
		)
			return false;
		return (
			(rule.limit === undefined ||
				cmp(counts.get(rule.id) ?? zero, amount(String(rule.limit))) < 0) &&
			matches(rule.conditions)
		);
	}
	return {
		begin(time: number, measured: Map<string, Decimal>) {
			at = time;
			meters = measured;
			lines.clear();
			subtotal = zero;
		},
		eligible,
		matches,
		execute(rule: CommercialRule) {
			for (const posting of rule.postings ?? [])
				if (!post(rule.id, posting)) return false;
			accrue(counts, rule.id, amount("1"));
			return true;
		},
		close() {
			high = max(high, total);
			return matches(plan.requirements);
		},
		finish(outcome?: string) {
			return {
				currency,
				units: outcome === undefined ? "0" : fmt(read(outcome)),
				cash: fmt(total),
				exposure: fmt(high),
				remaining: amounts(balances()),
				counts: amounts(counts),
				variables: amounts(variables),
				entries,
			};
		},
	};
}
