import {
	isJsonObject,
	type JsonValue,
	parseJsonValue,
} from "../../src/json.js";

export function uploadedWorkerTags(body: string): JsonValue {
	const part = body
		.split("\r\n--")
		.find((entry) => entry.includes('name="metadata"'));
	const metadata = parseJsonValue(part?.split("\r\n\r\n")[1] ?? "null");
	if (!isJsonObject(metadata)) throw new Error("the upload has no metadata");
	return metadata.tags ?? [];
}
