import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJsonValue,
} from "../../src/json.js";

export function uploadedWorkerMetadata(body: string): JsonObject {
	const part = body
		.split("\r\n--")
		.find((entry) => entry.includes('name="metadata"'));
	const metadata = parseJsonValue(part?.split("\r\n\r\n")[1] ?? "null");
	if (!isJsonObject(metadata)) throw new Error("the upload has no metadata");
	return metadata;
}

export function uploadedWorkerTags(body: string): JsonValue {
	return uploadedWorkerMetadata(body).tags ?? [];
}
