import type { JsonObject, JsonValue } from "@bufbuild/protobuf";
import { type Document, parseDocument } from "yaml";
import type { ManifestIssue } from "./parse.js";

export function readYaml(
	text: string,
	prepare?: (document: Document) => void,
): { value: JsonValue } | { issues: readonly ManifestIssue[] } {
	const document = parseDocument(text);
	const refused = (errors: readonly unknown[]) => ({
		issues: errors.map((error) => ({
			path: "",
			message: error instanceof Error ? error.message : String(error),
		})),
	});
	if (document.errors.length > 0) return refused(document.errors);
	prepare?.(document);
	try {
		return { value: document.toJS() as JsonValue };
	} catch (error) {
		return refused([error]);
	}
}

export function isObject(value: JsonValue | undefined): value is JsonObject {
	return value !== undefined && value !== null && Object(value) === value
		? !Array.isArray(value)
		: false;
}
