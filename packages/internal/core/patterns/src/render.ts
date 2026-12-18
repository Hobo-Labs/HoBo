import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { isTypeScriptBindingName } from "@hobo/core/source-literals";

import {
	ParameterKind,
	type PatternManifest,
	type PatternRenderReceipt,
	PatternRenderReceiptSchema,
	ReceiptStatus,
	RenderingKind,
} from "./_generated/patterns_pb.js";
import type { PatternCatalog } from "./catalog.js";
import { readRenderingBody } from "./catalog.js";
import type { JsonValue } from "./json.js";
import { PatternParseError } from "./parse.js";

const TOKEN = /\{\{\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}/gu;

export function fillTemplate(
	body: string,
	params: Readonly<Record<string, string>>,
): string {
	return body.replace(TOKEN, (_, name: string) => {
		const value = Object.hasOwn(params, name) ? params[name] : undefined;
		if (value === undefined) {
			throw new PatternParseError(`missing parameter ${name}`);
		}
		return value;
	});
}

const RESOURCE_NAME = /^[a-z][a-z0-9-]*$/u;
const PACKAGE_NAME =
	/^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/u;
const PROFILE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const INTEGER = /^-?(?:0|[1-9][0-9]*)$/u;
const BOOLEAN = /^(?:true|false)$/u;
const NEEDS_ESCAPE_IN_QUOTES = /["'`\\\p{Cc}\p{Cf}\u2028\u2029]|\$\{|\*\//u;
const UNSAFE_PATH_CHARACTER = /[\\\p{Cc}\p{Cf}\u2028\u2029]/u;

function refuse(name: string, what: string): never {
	throw new PatternParseError(`${name} is not ${what}`);
}

function parseParam(
	param: PatternManifest["parameters"][number],
	text: string,
): string {
	switch (param.kind) {
		case ParameterKind.TYPESCRIPT_IDENTIFIER:
			return /^[A-Za-z_][A-Za-z0-9_]*$/u.test(text) &&
				isTypeScriptBindingName(text)
				? text
				: refuse(param.name, "a TypeScript identifier");
		case ParameterKind.TYPESCRIPT_STRING:
			return NEEDS_ESCAPE_IN_QUOTES.test(text)
				? refuse(param.name, "text that fits between quotes")
				: text;
		case ParameterKind.JSON_STRING:
			return JSON.stringify(text).slice(1, -1);
		case ParameterKind.RESOURCE_NAME:
			return RESOURCE_NAME.test(text)
				? text
				: refuse(param.name, "a resource name");
		case ParameterKind.PACKAGE_NAME:
			return text === "" || PACKAGE_NAME.test(text)
				? text
				: refuse(param.name, "a package name");
		case ParameterKind.PROFILE_ID:
			return text === "" || PROFILE_ID.test(text)
				? text
				: refuse(param.name, "a profile id");
		case ParameterKind.INTEGER:
			return text === "" || INTEGER.test(text)
				? text
				: refuse(param.name, "an integer");
		case ParameterKind.BOOLEAN:
			return text === "" || BOOLEAN.test(text)
				? text
				: refuse(param.name, "a boolean");
		case ParameterKind.RELATIVE_PATH:
			return text.startsWith("/") ||
				text.includes("..") ||
				UNSAFE_PATH_CHARACTER.test(text)
				? refuse(param.name, "a safe relative path")
				: text;
		case ParameterKind.LITERAL_CHOICE:
			return param.choices.length > 0 && !param.choices.includes(text)
				? refuse(param.name, "an allowed choice")
				: text;
		default:
			return text;
	}
}

export function parseParams(
	pattern: PatternManifest,
	raw: Readonly<Record<string, JsonValue>> | undefined,
) {
	const out: Record<string, string> = Object.create(null);
	for (const param of pattern.parameters) {
		const value =
			(raw && Object.hasOwn(raw, param.name) ? raw[param.name] : undefined) ??
			param.defaultWire;
		if ((value === undefined || value === "") && param.required) {
			throw new PatternParseError(`${pattern.id}: missing ${param.name}`);
		}
		out[param.name] = parseParam(param, String(value ?? ""));
	}
	return out;
}

/**
 * The rendering to use when nothing else selected one: the explicit default, or
 * the first listed. A pattern with no renderings at all is a malformed pattern,
 * so say that instead of handing back `undefined`.
 */
function defaultRendering<T extends { readonly isDefault?: boolean }>(
	renderings: readonly T[],
): T[] {
	const chosen = renderings.find((item) => item.isDefault) ?? renderings[0];
	if (chosen === undefined) {
		throw new Error("pattern has no renderings");
	}
	return [chosen];
}

export function renderPattern(input: {
	readonly catalog: PatternCatalog;
	readonly pattern: PatternManifest;
	readonly renderingId?: string;
	readonly params?: Readonly<Record<string, JsonValue>>;
}): PatternRenderReceipt {
	const named = input.renderingId
		? input.pattern.renderings.filter(
				(item) => item.renderingId === input.renderingId,
			)
		: [];
	const multiFile = input.pattern.renderings.filter(
		(item) =>
			item.kind === RenderingKind.FILE || item.kind === RenderingKind.PROJECT,
	);
	const renderings =
		named.length > 0
			? named
			: multiFile.length > 1
				? multiFile
				: defaultRendering(input.pattern.renderings);
	const params = parseParams(input.pattern, input.params);
	const files = renderings.map((rendering) => {
		const body = fillTemplate(
			readRenderingBody(input.catalog, input.pattern, rendering.renderingId),
			params,
		);
		const path = fillTemplate(
			rendering.outputFiles[0] ||
				`src/${input.pattern.id.replaceAll(".", "-")}.ts`,
			params,
		);
		if (path.startsWith("/") || path.includes("..")) {
			throw new PatternParseError("rendering path escapes destination");
		}
		return {
			path,
			digest: createHash("sha256").update(body).digest("hex"),
			contents: body,
		};
	});
	const digest = createHash("sha256")
		.update(files.map((file) => file.digest).join(":"))
		.digest("hex");
	return create(PatternRenderReceiptSchema, {
		patternId: input.pattern.id,
		patternVersion: input.pattern.version,
		renderingId: renderings[0]?.renderingId ?? "",
		files,
		snippetDigest: digest,
		catalogDigest: input.catalog.digest,
		vocabularyDigest: "",
		encoderId: "hobo-ontology-vector-v1",
		replayDigest: digest,
		llmCalls: 0,
		llmInputTokens: 0,
		llmOutputTokens: 0,
		status: ReceiptStatus.ACCEPTED,
		reasonCode: "rendered",
	});
}
