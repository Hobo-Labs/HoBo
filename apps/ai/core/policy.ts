import type { JsonValue } from "@hobo/core/json";
import { isJsonArray, isJsonObject, isJsonString } from "@hobo/core/json-value";
import { validBudget } from "./budget.js";
import {
	modelId,
	type Offer,
	outputLimit,
	providers,
	type Question,
	type RequestPolicy,
	type Selection,
} from "./catalog.js";
import { tokenPrice } from "./pricing.js";

export function checkQuestion({ prompt, preference }: Question) {
	if (!isJsonString(prompt) || !prompt.trim() || prompt.length > 500)
		throw new Error("Write a question of up to 500 characters.");
	if (preference !== "economy" && preference !== "quality")
		throw new Error("Choose a routing policy.");
}
export function parsePolicy(value?: JsonValue) {
	if (value === undefined)
		return { routes: providers.map((p) => ({ tag: p.tag, id: p.initial })) };
	if (
		!isJsonObject(value) ||
		!isJsonArray(value.routes) ||
		value.routes.length > providers.length
	)
		throw new Error("Check your routing policy.");
	const routes: Selection[] = [];
	for (const row of value.routes) {
		if (
			!isJsonObject(row) ||
			!isJsonString(row.tag) ||
			!isJsonString(row.id) ||
			!modelId.test(row.id) ||
			!providers.some((p) => p.tag === row.tag) ||
			routes.some((p) => p.tag === row.tag)
		)
			throw new Error("Choose a valid model for each provider.");
		routes.push({ tag: row.tag, id: row.id });
	}
	if (!routes.length) throw new Error("Choose at least one provider.");
	return { routes };
}
export function checkInput(input: RequestPolicy) {
	checkQuestion(input);
	if (!validBudget(input.cents))
		throw new Error(
			"Choose a limit from 0 to 100 cents with up to four decimal places.",
		);
	return parsePolicy(input.policy);
}
export function planQuestion(request: RequestPolicy, catalog: Offer[]) {
	const { routes: requested } = checkInput(request);
	const offers = requested.flatMap(({ tag, id }) =>
		catalog.filter((o) => o.tag === tag && o.id === id),
	);
	const inputTokens = new TextEncoder().encode(request.prompt).length + 256;
	const prices = offers.flatMap((offer) => {
		const price = tokenPrice(
			offer,
			{ input: inputTokens, output: outputLimit(offer) },
			request.cents,
		);
		if (!price) return [];
		return [
			{ ...offer, withinBudget: price.withinBudget, maxCents: price.cents },
		];
	});
	const routes = prices.filter((p) => p.withinBudget);
	if (request.preference === "economy")
		routes.sort((a, b) => a.maxCents - b.maxCents);
	else
		routes.sort(
			(a, b) =>
				requested.findIndex((p) => p.tag === a.tag) -
				requested.findIndex((p) => p.tag === b.tag),
		);
	const chosen = routes[0];
	const first = requested[0];
	const reason = !chosen
		? prices.length
			? "No model fits. Raise your limit or pick a lower-priced model."
			: "No price available. Choose another model or reload the list."
		: request.preference === "economy"
			? "Lowest estimated cost among your choices."
			: first?.tag === chosen.tag
				? "Your preferred model fits the limit."
				: prices.some((p) => p.tag === first?.tag)
					? "Your first choice is over budget. This model fits."
					: "Your first choice is unavailable. This model fits.";
	return { inputTokens, prices, routes, chosen, reason };
}
export type Plan = ReturnType<typeof planQuestion>;
