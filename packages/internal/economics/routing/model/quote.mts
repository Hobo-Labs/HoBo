import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	type ComparisonRequest,
	compareProviders,
	parseComparisonRequest,
} from "@hobo/economics-calculator";
import { verifyComparison } from "../../calculator/model/verify-comparison.mts";
import {
	type Network,
	parseNetwork,
	quoteNetwork,
	route,
} from "../dist/index.js";
import { verify } from "./certify.mts";

export function micros(s: string) {
	ok(/^\d+(\.\d+)?$/.test(s));
	const [whole, part = ""] = s.split(".");
	ok(whole);
	const factor = 1000000n;
	const numerator = BigInt(whole + part) * factor;
	const scale = 10n ** BigInt(part.length);
	strictEqual(numerator % scale, 0n, "fractional micro");
	return numerator / scale;
}
export function verifyPrices(
	input: { network: Network; pricing: ComparisonRequest },
	currency: string,
) {
	const request = parseComparisonRequest(input.pricing);
	const network = structuredClone(parseNetwork(input.network));
	strictEqual(request.at, network.now);
	if (request.budget !== undefined)
		strictEqual(micros(request.budget), BigInt(network.budgetMicros));
	const prices = compareProviders(request);
	const pricing = verifyComparison(request, prices);
	strictEqual(prices.length, network.resources.length);
	for (const resource of network.resources) {
		const price = prices.find((x) => x.id === resource.id);
		ok(price?.status === "estimated");
		strictEqual(price.currency, currency);
		resource.fixedMicros = String(micros(price.cash));
	}
	deepStrictEqual(quoteNetwork(input.network, request), network);
	return { network, pricing };
}
if (import.meta.main) {
	const [file, currency] = process.argv.slice(2);
	ok(file && currency);
	const { network, pricing } = verifyPrices(
		JSON.parse(readFileSync(file, "utf8")),
		currency,
	);
	const decision = route(network);
	console.log(
		JSON.stringify({
			pricing,
			routing: verify(network, decision),
			status: decision.status,
			decision,
		}),
	);
}
