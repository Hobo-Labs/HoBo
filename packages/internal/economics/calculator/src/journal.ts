import { parseAmount } from "./_generated/cue/data_models/parse.js";
import type {
	CommercialPlan,
	CommercialRule,
	Posting,
	Predicate,
	Valuation,
} from "./_generated/cue/data_models/types.js";
import {
	compareDecimal as cmp,
	convertedCash,
	type Decimal,
	formatDecimal as fmt,
	multiplyDecimal as mul,
	negateDecimal,
	DECIMAL_ZERO as zero,
} from "./decimal.js";
import { accrue, active, amounts } from "./funding.js";
import { adjust, initial, interpret, settled } from "./interpreter.js";
import { rebateDue, validAt } from "./kernel.js";
import { bounded, quantize } from "./measurement.js";
import { amount, incrementalRate } from "./rates.js";

function requireValue(values: Map<string, Decimal>, name: string) {
	const value = values.get(name);
	if (!value) throw new RangeError(`unknown value: ${name}`);
	return value;
}

export function journal(plan: CommercialPlan, currency: string) {
	const grants = plan.balances ?? [];
	const lots = grants.map((grant, index) => ({
		account: grant.asset,
		starts: grant.starts ?? 0,
		expires: grant.expires ?? Number.MAX_SAFE_INTEGER,
		key: String(index),
	}));
	if (lots.some((lot) => lot.expires <= lot.starts))
		throw new RangeError("empty grant window");
	const tariffs = new Map(
		(plan.tariffs ?? []).map((rate) => [rate.dimension, rate]),
	);
	let state = interpret(
		initial(),
		grants.map((grant, index) => ({
			kind: "credit",
			key: String(index),
			amount: amount(grant.amount),
		})),
	);
	function apply(
		kind: Parameters<typeof interpret>[1][number]["kind"],
		key = "",
		quantity = zero,
	) {
		state = interpret(state, [{ kind, key, amount: quantity }]);
	}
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
	function balances() {
		const assets = new Map<string, Decimal>();
		for (const lot of lots)
			if (validAt(BigInt(at), BigInt(lot.starts), BigInt(lot.expires)))
				accrue(assets, lot.account, requireValue(state.lots, lot.key));
		return assets;
	}

	function read(ref: string): Decimal {
		if (ref === "subtotal") return state.subtotal;
		if (ref === "total") return state.total;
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
				return state.counts.get(key) ?? zero;
			case "line":
				return state.lines.get(key) ?? zero;
			case "paid":
				return state.paid.get(key) ?? zero;
			case "var":
				return requireValue(state.variables, key);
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
		const basis = read(spec.per ?? "1");
		if (basis.coefficient <= 0n)
			throw new RangeError("nonpositive denominator");
		const deduction = read(spec.deduct ?? "0");
		const low = read(spec.minimum ?? "0");
		const high = read(spec.maximum ?? "0");
		if (
			spec.minimum !== undefined &&
			spec.maximum !== undefined &&
			cmp(low, high) > 0
		)
			throw new RangeError("inverted valuation limits");
		result = adjust(
			result,
			spec.per !== undefined,
			basis,
			deduction,
			spec.minimum !== undefined,
			low,
			spec.maximum !== undefined,
			high,
		);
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
		if (kind === "set") apply(kind, account, quantity);
		else if (kind === "credit") {
			const key = String(lots.length);
			apply(kind, key, quantity);
			lots.push({
				account,
				starts: at,
				expires:
					lifetime === undefined ? Number.MAX_SAFE_INTEGER : at + lifetime,
				key,
			});
		} else if (kind === "debit") {
			apply(kind, account, quantity);
			for (const lot of lots.slice().sort((a, b) => a.expires - b.expires)) {
				if (settled(state)) break;
				if (
					lot.account === account &&
					validAt(BigInt(at), BigInt(lot.starts), BigInt(lot.expires))
				)
					apply("consume", lot.key);
			}
			if (!settled(state)) return false;
		} else {
			const source = posting.currency ?? currency;
			if ((source !== currency) !== (exchange !== undefined))
				throw new RangeError("require exchange exactly for foreign currency");
			const fx = read(exchange ?? "1");
			if (fx.coefficient <= 0n) throw new RangeError("invalid FX rate");
			const cash = bounded(convertedCash(quantity, fx, kind));
			apply(kind, account, kind === "refund" ? negateDecimal(cash) : cash);
			bounded(state.total);
			bounded(state.subtotal);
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
				cmp(state.counts.get(rule.id) ?? zero, amount(String(rule.limit))) <
					0) &&
			matches(rule.conditions)
		);
	}
	return {
		begin(time: number, measured: Map<string, Decimal>) {
			at = time;
			meters = measured;
			apply("begin");
		},
		eligible,
		matches,
		execute(rule: CommercialRule) {
			const prior = state;
			const size = lots.length;
			const length = entries.length;
			let committed = false;
			try {
				for (const posting of rule.postings ?? [])
					if (!post(rule.id, posting)) return false;
				apply("count", rule.id);
				committed = true;
				return true;
			} finally {
				if (!committed) {
					state = prior;
					lots.length = size;
					entries.length = length;
				}
			}
		},
		close() {
			apply("close");
			return matches(plan.requirements);
		},
		finish(outcome?: string) {
			return {
				currency,
				units: outcome === undefined ? "0" : fmt(read(outcome)),
				cash: fmt(state.total),
				exposure: fmt(state.peak),
				remaining: amounts(balances()),
				counts: amounts(state.counts),
				variables: amounts(state.variables),
				entries: entries.slice(),
			};
		},
	};
}
