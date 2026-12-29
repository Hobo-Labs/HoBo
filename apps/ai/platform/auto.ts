import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
} from "@hobo/core/json";
import { validBudget } from "../core/budget.js";
import { chatOutputLimit, modelId } from "../core/model-route.js";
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
				m.tool_calls !== undefined ||
				m.function_call !== undefined ||
				!isJsonString(m.role) ||
				!["user", "system", "assistant", "developer"].includes(m.role),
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
	const approval = /^(go ahead|continue|yes|do it|proceed)[.!]?$/iu;
	return prompts.findLast((text) => text && !approval.test(text)) ?? last;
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
	const { max_completion_tokens: completion, max_tokens: legacy } = body;
	if (completion !== undefined && legacy !== undefined)
		throw Error("Supply one output limit.");
	const max = completion === undefined ? legacy : completion;
	if (
		max !== undefined &&
		(!isJsonNumber(max) ||
			!Number.isSafeInteger(max) ||
			max < 1 ||
			max > chatOutputLimit)
	)
		throw Error("Invalid output limit.");
	const available = selectChat(modelId, { gateway: rules }, connections);
	const rates = await modelRates(fetcher, available.map(routeId));
	const offers = available.flatMap((c) => rates.get(routeId(c)) ?? []);
	const req = { prompt, cents: budgetCents, preference: "auto" } as const;
	const encoder = new TextEncoder();
	const envelopeBytes = encoder.encode(JSON.stringify(body)).length;
	const messageBytes = encoder.encode(JSON.stringify(body.messages)).length;
	const plan = rankOffers(
		req,
		offers,
		envelopeBytes + 32,
		trials,
		max,
		messageBytes,
	);
	if (!plan.chosen) throw Error(plan.reason);
	const selected = plan.routes.flatMap((o) =>
		available.filter((c) => c.tag === o.tag && c.model === o.id),
	);
	const payload: JsonObject =
		max === undefined
			? { ...body, max_tokens: plan.chosen.outputTokens }
			: body;
	return { selected, payload, plan, rates };
}
