import type { JsonObject, JsonValue } from "@hobo/core/json";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "@hobo/core/json-value";

function number(value: JsonValue | undefined, min: number, max: number) {
	if (
		!isJsonNumber(value) ||
		!Number.isFinite(value) ||
		value < min ||
		value > max
	)
		throw Error("Invalid sampling parameter.");
	return value;
}
type SamplingOptions = {
	temperature?: number;
	topP?: number;
	frequencyPenalty?: number;
	presencePenalty?: number;
	stopSequences?: string[];
	seed?: number;
	toolChoice?:
		| "auto"
		| "none"
		| "required"
		| { type: "tool"; toolName: string };
};
export function sampling(body: JsonObject) {
	const options: SamplingOptions = {};
	if (body.temperature != null)
		options.temperature = number(body.temperature, 0, 2);
	if (body.top_p != null) options.topP = number(body.top_p, 0, 1);
	if (body.frequency_penalty != null)
		options.frequencyPenalty = number(body.frequency_penalty, -2, 2);
	if (body.presence_penalty != null)
		options.presencePenalty = number(body.presence_penalty, -2, 2);
	if (body.seed != null) {
		if (!isJsonNumber(body.seed) || !Number.isSafeInteger(body.seed))
			throw Error("Invalid seed.");
		options.seed = body.seed;
	}
	const stop = body.stop;
	if (stop != null) {
		const words = isJsonString(stop) ? [stop] : stop;
		if (!isJsonArray(words) || words.length > 4 || !words.every(isJsonString))
			throw Error("Invalid stop sequence.");
		options.stopSequences = words;
	}
	const choice = body.tool_choice;
	if (choice === "none" || choice === "required" || choice === "auto")
		options.toolChoice = choice;
	else if (
		isJsonObject(choice) &&
		choice.type === "function" &&
		isJsonObject(choice.function) &&
		isJsonString(choice.function.name)
	)
		options.toolChoice = { type: "tool", toolName: choice.function.name };
	else if (choice != null) throw Error("Invalid tool choice.");
	return options;
}
