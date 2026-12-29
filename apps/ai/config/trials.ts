import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	parseJsonValue,
} from "@hobo/core/json";
import type { Trial } from "../core/task-cost.js";

export function trials(
	value: string | undefined,
	models: Set<string>,
): Trial[] {
	const rows = parseJsonValue(value ?? "[]");
	if (!isJsonArray(rows)) throw Error("Invalid HOBO_AI_TASK_TRIALS.");
	const keys = new Set<string>();
	return rows.map((row) => {
		if (!isJsonObject(row)) throw Error("Invalid task trial.");
		const { category, tier, model, attempts, passed, outputTokens } = row;
		if (
			(category !== "knowledge" &&
				category !== "transform" &&
				category !== "math" &&
				category !== "analysis" &&
				category !== "code") ||
			(tier !== "light" &&
				tier !== "standard" &&
				tier !== "advanced" &&
				tier !== "frontier") ||
			!isJsonString(model) ||
			!models.has(model) ||
			!isJsonNumber(attempts) ||
			!Number.isSafeInteger(attempts) ||
			attempts < 20 ||
			!isJsonNumber(passed) ||
			!Number.isSafeInteger(passed) ||
			passed < 0 ||
			passed > attempts ||
			!isJsonNumber(outputTokens) ||
			!Number.isSafeInteger(outputTokens) ||
			outputTokens < passed ||
			outputTokens > 8192 * attempts
		)
			throw Error("Invalid task trial.");
		const key = [model, category, tier].join(" ");
		if (keys.has(key)) throw Error("Duplicate task trial.");
		keys.add(key);
		return { category, tier, model, attempts, passed, outputTokens };
	});
}
