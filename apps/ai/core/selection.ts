import type { JsonValue } from "@hobo/core/json";
import { isJsonArray, isJsonObject, isJsonString } from "@hobo/core/json-value";
import { modelId } from "./model-route.js";
import { type ModelConnection, routeId } from "./models.js";

function list(value: JsonValue | undefined) {
	if (value === undefined) return [];
	if (!isJsonArray(value) || !value.length || !value.every(isJsonString))
		throw new Error("Expected a non-empty list of names.");
	return value;
}

export function selectChat(
	model: string,
	options: JsonValue | undefined,
	connections: ModelConnection[],
) {
	if (options !== undefined && !isJsonObject(options))
		throw new Error("Invalid provider options.");
	const rules = options?.gateway;
	if (rules !== undefined && !isJsonObject(rules))
		throw new Error("Invalid gateway options.");
	if (
		rules &&
		Object.keys(rules).some(
			(k) => !["order", "only", "models", "user", "tags"].includes(k),
		)
	)
		throw Error("Unsupported routing requirement.");
	const only = list(rules?.only);
	const order = list(rules?.order);
	const fallbacks = list(rules?.models);
	const available = connections.filter(
		(c) => !only.length || only.includes(c.tag),
	);
	if (model !== modelId) {
		return [...new Set([model, ...fallbacks])].map((id) => {
			const connection = available.find((c) => routeId(c) === id);
			if (!connection) throw new Error("Model unavailable.");
			return connection;
		});
	}
	if (fallbacks.length)
		throw new Error("Choose a primary model for explicit fallback.");
	if (!order.length) return available;
	const rank = (c: ModelConnection) =>
		order.includes(c.tag) ? order.indexOf(c.tag) : order.length;
	return available.sort((a, b) => rank(a) - rank(b));
}
