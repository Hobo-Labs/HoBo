import type { JsonValue } from "@hobo/core/json";
import { isJsonArray, isJsonObject, isJsonString } from "@hobo/core/json-value";
import { validBudget } from "./budget.js";
import {
	modelId,
	nativeModels,
	type Offer,
	outputLimit,
	providers,
	type Question,
	type RequestPolicy,
	type Selection,
} from "./catalog.js";
import { tokenPrice } from "./pricing.js";
import { classifyTask } from "./task.js";
import { type Trial, taskCost } from "./task-cost.js";

export function checkQuestion({ prompt, preference }: Question) {
	if (!isJsonString(prompt) || !prompt.trim() || prompt.length > 500)
		throw new Error("Write a question of up to 500 characters.");
	if (
		preference !== "economy" &&
		preference !== "quality" &&
		preference !== "auto"
	)
		throw new Error("Choose a routing policy.");
}
export function parsePolicy(value?: JsonValue, auto = false) {
	if (value === undefined && auto)
		return { routes: nativeModels.map(({ tag, id }) => ({ tag, id })) };
	if (value === undefined)
		return { routes: providers.map((p) => ({ tag: p.tag, id: p.initial })) };
	if (
		!isJsonObject(value) ||
		!isJsonArray(value.routes) ||
		value.routes.length > (auto ? 64 : providers.length)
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
			routes.some((p) => p.tag === row.tag && (!auto || p.id === row.id))
		)
			throw new Error("Choose valid, distinct model routes.");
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
	return parsePolicy(input.policy, input.preference === "auto");
}
export function planQuestion(
	request: RequestPolicy,
	catalog: Offer[],
	trials: readonly Trial[] = [],
) {
	const { routes: requested } = checkInput(request);
	const offers = requested.flatMap(({ tag, id }) =>
		catalog.filter((o) => o.tag === tag && o.id === id),
	);
	return rankOffers(
		request,
		offers,
		new TextEncoder().encode(request.prompt).length,
		trials,
	);
}
export function rankOffers(
	request: RequestPolicy,
	offers: Offer[],
	bytes: number,
	trials: readonly Trial[] = [],
	maxTokens?: number,
	forecastBytes = bytes,
) {
	const inputTokens = bytes + 256;
	const task =
		request.preference === "auto" ? classifyTask(request.prompt) : undefined;
	const prices = offers.flatMap((offer) => {
		const limit = task ? (maxTokens ?? task.limit) : outputLimit(offer);
		if (
			task &&
			(limit > (offer.maxOutput ?? 8192) ||
				inputTokens + limit > (offer.context ?? 1000000))
		)
			return [];
		const price = tokenPrice(
			offer,
			{ input: inputTokens, output: limit },
			request.cents,
		);
		if (!price) return [];
		const estimate = task
			? taskCost(offer, task, Math.ceil(forecastBytes / 3) + 8, limit, trials)
			: undefined;
		return [
			{
				...offer,
				outputTokens: limit,
				withinBudget: price.withinBudget,
				maxCents: price.cents,
				estimate,
			},
		];
	});
	const routes = prices.filter(
		(p) => p.withinBudget && (!task || p.estimate?.qualified),
	);
	if (task) {
		routes.sort(
			(a, b) =>
				(a.estimate?.perSuccessCents ?? Infinity) -
					(b.estimate?.perSuccessCents ?? Infinity) || a.maxCents - b.maxCents,
		);
		const chosen = routes[0];
		const reason = chosen
			? task.tier +
				" " +
				task.category +
				" · Lowest estimated cost per success among qualified models."
			: prices.some((p) => p.estimate?.qualified)
				? "No qualified model fits the budget."
				: "No model meets the task benchmark and output requirements.";
		return { inputTokens, prices, routes, chosen, reason, task };
	}
	if (request.preference === "economy")
		routes.sort((a, b) => a.maxCents - b.maxCents);
	const chosen = routes[0];
	const first = request.policy?.routes[0] ?? providers[0];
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
	return { inputTokens, prices, routes, chosen, reason, task };
}
export type Plan = ReturnType<typeof planQuestion>;
