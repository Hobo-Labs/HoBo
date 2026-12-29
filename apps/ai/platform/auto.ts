import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
} from "@hobo/core/json";
import { validBudget } from "../core/budget.js";
import { modelId } from "../core/model-route.js";
import { type ModelConnection, routeId } from "../core/models.js";
import { modelRates } from "../core/offers.js";
import { rankOffers } from "../core/policy.js";
import { selectChat } from "../core/selection.js";
import type { Trial } from "../core/task-cost.js";

function taskText(body: JsonObject) {
	const { messages } = body;
	if (
		!isJsonArray(messages) ||
		body.tools !== undefined ||
		messages.some(
			(m) =>
				!isJsonObject(m) ||
				!isJsonString(m.content) ||
				!["user", "system", "assistant", "developer"].includes(String(m.role)),
		)
	)
		throw Error("Auto routing needs text messages without tools.");
	const prompts = messages.flatMap((m) =>
		isJsonObject(m) && m.role === "user" && isJsonString(m.content)
			? [m.content.trim()]
			: [],
	);
	const last = prompts.at(-1);
	if (!last) throw Error("Supply a user message.");
	return /^(go ahead|continue|yes|do it|proceed)[.!]?$/iu.test(last)
		? prompts.slice(-2).join("\n")
		: last;
}

export async function autoChat(
	body: JsonObject,
	connections: ModelConnection[],
	fetcher: typeof fetch,
	trials: Trial[],
) {
	const prompt = taskText(body);
	const { providerOptions: options } = body;
	if (!isJsonObject(options) || !isJsonObject(options.gateway))
		throw Error("Supply providerOptions.gateway.budgetCents.");
	const { budgetCents } = options.gateway;
	const rules = Object.fromEntries(
		Object.entries(options.gateway).filter(([key]) => key !== "budgetCents"),
	);
	if (!isJsonNumber(budgetCents) || !validBudget(budgetCents))
		throw Error("Invalid auto budget.");
	const available = selectChat(modelId, { gateway: rules }, connections);
	const rates = await modelRates(fetcher, available.map(routeId));
	const offers = available.flatMap((c) => rates.get(routeId(c)) ?? []);
	const max = body.max_completion_tokens ?? body.max_tokens;
	if (body.max_completion_tokens !== undefined && body.max_tokens !== undefined)
		throw Error("Supply one output limit.");
	if (max !== undefined && !isJsonNumber(max))
		throw Error("Invalid output limit.");
	const req = { prompt, cents: budgetCents, preference: "auto" } as const;
	const bytes = new TextEncoder().encode(JSON.stringify(body)).length;
	const plan = rankOffers(
		req,
		offers,
		bytes + 32,
		trials,
		isJsonNumber(max) ? max : undefined,
	);
	if (!plan.chosen) throw Error(plan.reason);
	const selected = plan.routes.flatMap((o) =>
		available.filter((c) => c.tag === o.tag && c.model === o.id),
	);
	const payload =
		max === undefined
			? { ...body, max_tokens: plan.chosen.outputTokens }
			: body;
	return { selected, payload, plan, rates };
}
