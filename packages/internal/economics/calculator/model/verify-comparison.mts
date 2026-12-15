import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import {
	type Adjustment,
	type ComparisonRequest,
	compareProviders,
	type MeterUsage,
	type ProviderOffer,
	parseComparisonRequest,
} from "../dist/index.js";
import { convertUnits } from "../dist/settlement.js";
import { verifyComparisonFailure } from "./comparison-failure.mts";
import { exhausted } from "./funding-work.mts";
import {
	all,
	any,
	choose,
	decimal,
	equal,
	implies,
	plus,
	problem,
	recordMatches,
	sum,
	tariff,
	tariffDomain,
	windowAt,
} from "./terms.mts";

type Estimate = ReturnType<typeof compareProviders>[number];
function convert(item: MeterUsage, target: string) {
	const source = item.unit;
	if ([source, target].some((u) => u.includes("->"))) return;
	if (source === target) return decimal(item.quantity);
	const ratios = new Map([
		["GB/byte", 10 ** 9],
		["GiB/byte", 2 ** 30],
		["MB/byte", 10 ** 6],
		["MiB/byte", 2 ** 20],
		["minute/second", 60],
		["hour/second", 3600],
		["hour/minute", 60],
		["MTok/token", 10 ** 6],
		["kTok/token", 1000],
	]);
	if (source.includes("/") || target.includes("/")) return;
	const key = `${source}/${target}`;
	const factor = ratios.get(key);
	if (factor) return `(* ${decimal(item.quantity)} ${decimal(factor)})`;
	if (key === "GB/GiB" || key === "GiB/GB")
		return `(/ (* ${decimal(item.quantity)} ${decimal(source === "GB" ? 10 ** 9 : 2 ** 30)}) ${decimal(target === "GB" ? 10 ** 9 : 2 ** 30)})`;
	if (key === "token/MTok" || key === "token/kTok")
		return `(/ ${decimal(item.quantity)} ${target === "MTok" ? 1000000 : 1000})`;
	return;
}

function verifyOffer(r: ComparisonRequest, o: ProviderOffer, result: Estimate) {
	strictEqual(result.currency, o.currency);
	const p = problem();
	const active = (w: { starts?: number; expires?: number }) =>
		windowAt(w, r.at);
	function adjust(start: string, steps: Adjustment[] = []) {
		for (const step of steps) {
			p.check(
				"nonempty adjustment window",
				`(< ${step.starts ?? 0} ${step.expires ?? 4294967296})`,
				"sat",
			);
		}
		return steps.filter(active).reduce((value, s) => {
			const usage = r.usage.find((u) => u.dimension === s.dimension);
			strictEqual(s.threshold === undefined, s.dimension === undefined);
			const applies =
				s.dimension === undefined
					? "true"
					: `(>= ${decimal(usage?.quantity ?? "")} ${decimal(s.threshold ?? "")})`;
			if (s.maximum !== undefined)
				p.check(
					"active adjustment interval",
					implies(applies, `(<= ${decimal(s.minimum)} ${decimal(s.maximum)})`),
					"sat",
				);
			const reduced = `(larger ${decimal(s.minimum)} (- (* ${value} ${decimal(s.factor)}) ${decimal(s.deduction)}))`;
			return p.term(
				choose(
					applies,
					s.maximum ? `(smaller ${decimal(s.maximum)} ${reduced})` : reduced,
					value,
				),
			);
		}, start);
	}
	const lines: string[] = [];
	const priced: string[] = [];
	strictEqual(
		new Set(o.rates.map((rate) => rate.dimension)).size,
		o.rates.length,
	);
	const costs = [decimal(o.fixed)],
		usage = new Map<string, string>();
	for (const [i, item] of r.usage.entries()) {
		const rate = o.rates.find((x) => x.dimension === item.dimension);
		const quantity = rate && convert(item, rate.unit);
		const converted = rate && convertUnits(item.quantity, item.unit, rate.unit);
		if (!rate || !quantity) {
			strictEqual(result.status, "unpriced");
			strictEqual(result.dimension, item.dimension);
			p.check(
				"first unpriced dimension",
				all(priced, String(converted === undefined)),
				"sat",
			);
			return p.prove();
		}
		ok(converted !== undefined);
		priced.push(
			all(
				tariffDomain(rate),
				equal(quantity, decimal(converted)),
				`(>= ${quantity} 0)`,
			),
		);
		const charge = adjust(p.term(tariff(rate, quantity)), rate.adjustments);
		if (rate.settlement === "cash") costs.push(charge);
		else plus(usage, rate.settlement, charge);
		if (result.status === "estimated") {
			const line = result.lines[i];
			strictEqual(line?.dimension, item.dimension);
			strictEqual(line?.settlement, rate.settlement);
			lines.push(equal(charge, decimal(line?.amount ?? "")));
		}
	}
	p.check("exact price for every used tariff", all(priced), "sat");
	const negative = any(Array.from(usage.values(), (x) => `(< ${x} 0)`));
	if (result.status === "credit-refund-unsupported") {
		p.check("credit refund", negative, "sat");
		return p.prove();
	}
	ok(
		result.status === "estimated" ||
			result.status === "insufficient-credits" ||
			result.status === "incomplete",
	);
	p.check("unexpected credit refund", negative, "unsat");
	strictEqual(exhausted(r, o, usage, p), result.status === "incomplete");
	if (result.status === "incomplete") {
		deepStrictEqual(result, {
			id: o.id,
			currency: o.currency,
			status: "incomplete",
		});
		return p.prove();
	}
	const required = new Map(usage),
		assets = new Map<string, string>(),
		issued = new Map<string, string>();
	for (const g of (o.reserves ?? []).filter(active))
		plus(required, g.asset, decimal(g.amount));
	for (const g of (o.balances ?? []).filter(active)) {
		plus(assets, g.asset, decimal(g.amount));
		issued.set(g.asset, "true");
	}
	const purchases = result.status === "estimated" ? result.purchases : [];
	const invoices: string[] = [];
	const seen: string[] = [];
	for (const b of (o.bundles ?? []).filter(active)) {
		const chosen = purchases.find((x) => x.id === b.id);
		if (chosen) {
			seen.push(chosen.id);
			ok(Number.isSafeInteger(chosen.count) && chosen.count > 0);
		}
		const count = p.choice(b.id, 0, b.limit - b.purchased);
		lines.push(equal(count, decimal(chosen?.count ?? 0)));
		const rewards = new Map<string, string>(),
			earned = new Map<string, string>();
		const pieces = b.stages.map((stage, j) => {
			const next = b.stages[j + 1];
			const units = p.term(
				stageCount(
					decimal(b.purchased),
					count,
					decimal(stage.after),
					next ? decimal(next.after) : undefined,
				),
			);
			for (const g of stage.rewards.filter(active)) {
				const value = `(* ${units} ${decimal(g.amount)})`;
				plus(rewards, g.asset, value);
				plus(assets, g.asset, value);
				for (const table of [issued, earned])
					table.set(
						g.asset,
						any([table.get(g.asset) ?? "false", `(> ${units} 0)`]),
					);
			}
			return `(* ${units} ${decimal(b.price)} (/ ${decimal(10000 - stage.discountBps)} 10000))`;
		});
		const price = p.term(sum(pieces));
		invoices.push(price);
		if (chosen)
			lines.push(
				equal(price, decimal(chosen.cash)),
				recordMatches(rewards, chosen.rewards, earned),
			);
	}
	deepStrictEqual(
		seen,
		purchases.map((x) => x.id),
	);
	for (const [asset, minimum] of required)
		p.requireTerm(`(>= ${assets.get(asset) ?? "0"} ${minimum})`);
	if (result.status !== "estimated") {
		p.check("fundable wallet", "true", "unsat");
		return p.prove();
	}
	strictEqual(result.lines.length, r.usage.length);
	strictEqual(result.fixed, o.fixed);
	const total = adjust(sum([...costs, ...invoices]), o.adjustments);
	for (const [asset, value] of usage) {
		plus(assets, asset, `(- ${value})`);
		issued.set(asset, "true");
	}
	p.check(
		"invoice and wallet witness",
		all(
			lines,
			recordMatches(usage, result.usage),
			recordMatches(assets, result.remaining, issued),
			equal(total, decimal(result.cash)),
			equal(
				String(result.withinBudget),
				r.budget === undefined ? "true" : `(<= ${total} ${decimal(r.budget)})`,
			),
		),
		"sat",
	);
	p.check(
		"cheaper funding",
		`(< ${sum(invoices)} ${sum(purchases.map((x) => decimal(x.cash)))})`,
		"unsat",
	);
	p.check(
		"lower final invoice",
		`(< ${total} ${decimal(result.cash)})`,
		"unsat",
	);
	return p.prove();
}
export function verifyComparison(
	input: ComparisonRequest,
	supplied?: ReturnType<typeof compareProviders>,
) {
	return certifyComparison(input, supplied).checks;
}

export function certifyComparison(
	input: ComparisonRequest,
	supplied?: ReturnType<typeof compareProviders>,
) {
	const r = parseComparisonRequest(input);
	let report: ReturnType<typeof compareProviders>;
	try {
		report = compareProviders(r);
	} catch (error) {
		if (!(error instanceof RangeError) || supplied !== undefined) throw error;
		const failure = verifyComparisonFailure(r, error);
		const id = failure.rejection.offerId;
		let prefixChecks = 0;
		if (id !== undefined) {
			const index = r.offers.findIndex((o) => o.id === id);
			const first = r.offers[index];
			ok(first);
			if (index > 0) {
				const prefix = parseComparisonRequest({
					...r,
					offers: r.offers.slice(0, index),
				});
				prefixChecks = verifyReport(prefix, compareProviders(prefix));
			}
			throws(() => compareProviders({ ...r, offers: [first] }), {
				name: "RangeError",
				message: failure.rejection.reason,
			});
		}
		return { ...failure, prefixChecks, checks: failure.checks + prefixChecks };
	}
	if (supplied) deepStrictEqual(supplied, report);
	return { checks: verifyReport(r, report), report };
}
function verifyReport(
	r: ComparisonRequest,
	report: ReturnType<typeof compareProviders>,
) {
	deepStrictEqual(
		report.map((x) => x.id).sort(),
		r.offers.map((x) => x.id).sort(),
	);
	let checks = 0;
	const p = problem();
	for (const [i, result] of report.entries()) {
		const o = r.offers.find((x) => x.id === result.id);
		ok(o);
		checks += verifyOffer(r, o, result);
		const prev = report[i - 1];
		if (!prev) continue;
		if (prev.status === "estimated" && result.status === "estimated") {
			p.check(
				"offer ordering",
				`(${prev.id < result.id ? "<=" : "<"} ${decimal(prev.cash)} ${decimal(result.cash)})`,
				"sat",
			);
		} else if (prev.status !== "estimated")
			ok(result.status !== "estimated" && prev.id < result.id);
	}
	return checks + p.prove();
}

export function stageCount(
	start: string,
	count: string,
	lower: string,
	upper?: string,
) {
	const right = `(+ ${start} ${count})`;
	const end = upper ? `(smaller ${right} ${upper})` : right;
	return `(larger 0 (- ${end} (larger ${start} ${lower})))`;
}
