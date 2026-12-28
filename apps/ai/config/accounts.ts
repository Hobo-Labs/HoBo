import { type JsonValue, parseJsonValue } from "@hobo/core/json";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "@hobo/core/json-value";

function amount(value: JsonValue | undefined, scale: number) {
	if (value === undefined) return;
	if (
		!isJsonNumber(value) ||
		value < 0 ||
		!Number.isSafeInteger(Math.round(value * scale)) ||
		Math.round(value * scale) / scale !== value
	)
		throw Error("Invalid gateway limit.");
	return Math.round(value * scale);
}

export function accounts(value: string | undefined, available: Set<string>) {
	const rows = parseJsonValue(value ?? '[{"name":"default"}]');
	if (!isJsonArray(rows) || !rows.length)
		throw Error("Invalid HOBO_AI_ACCOUNTS.");
	const seen = new Set<string>();
	return rows.map((row) => {
		if (
			!isJsonObject(row) ||
			Object.keys(row).some(
				(k) => !["name", "models", "credits", "monthly", "rpm"].includes(k),
			)
		)
			throw Error("Invalid gateway account.");
		const { name, models } = row;
		if (
			!isJsonString(name) ||
			!/^[a-z][a-z0-9_]{0,30}$/u.test(name) ||
			seen.has(name)
		)
			throw Error("Expected unique gateway account names.");
		seen.add(name);
		const ids = models === undefined ? [...available] : models;
		if (
			!isJsonArray(ids) ||
			!ids.length ||
			!ids.every(isJsonString) ||
			ids.some((id) => !available.has(id))
		)
			throw Error("Invalid account model list.");
		return {
			name,
			models: new Set(ids),
			credits: amount(row.credits, 1e6),
			monthly: amount(row.monthly, 1e6),
			rpm: amount(row.rpm, 1),
		};
	});
}
export type Account = ReturnType<typeof accounts>[number];
