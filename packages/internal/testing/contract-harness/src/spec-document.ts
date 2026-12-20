import { createHash } from "node:crypto";

import { isJsonObject, isJsonString, parseJsonText } from "./json.js";
import type { PactDocument, PactInteraction } from "./pact.js";
import type { InteractionFailure } from "./verify.js";

export type SpecVocabulary = Readonly<{
	routes: ReadonlySet<string>;
	fields: ReadonlySet<string>;
}>;

export type SpecDocumentPin = Readonly<{
	url: string;
	commit: string;
	retrievedAt: string;
	sha256: string;
}>;

export class SpecDocumentPinError extends Error {
	constructor(pin: SpecDocumentPin, actual: string) {
		super(
			`spec document from ${pin.url} at ${pin.commit} hashes to ${actual}, not the pinned ${pin.sha256}`,
		);
		this.name = "SpecDocumentPinError";
	}
}

export function pinnedSpecVocabulary(
	markdown: string,
	pin: SpecDocumentPin,
): SpecVocabulary {
	const actual = createHash("sha256").update(markdown, "utf8").digest("hex");
	if (actual !== pin.sha256) throw new SpecDocumentPinError(pin, actual);
	return specVocabulary(markdown);
}

const FENCE = /^```([A-Za-z0-9_-]*)\s*$/;
const REQUEST_LINE = /^(GET|HEAD|POST|PUT|PATCH|DELETE)\s+(\S+)/;
const JSON_KEY = /"([^"\\\s]+)"\s*:/g;
const ABSOLUTE_URL = /https:\/\/[^\s"'`<>)]+/g;
const FORM_PAIR = /^&?([A-Za-z_][A-Za-z0-9_.-]*)=/;
const INLINE_CODE = /`([^`\n]+)`/g;

export function specVocabulary(markdown: string): SpecVocabulary {
	const routes = new Set<string>();
	const fields = new Set<string>();
	const prose: string[] = [];
	let block: { language: string; lines: string[] } | undefined;
	for (const line of markdown.split(/\r?\n/)) {
		const fence = FENCE.exec(line);
		if (fence !== null) {
			if (block === undefined) block = { language: fence[1] ?? "", lines: [] };
			else {
				readBlock(block.language, block.lines, routes, fields);
				block = undefined;
			}
			continue;
		}
		if (block === undefined) prose.push(line);
		else block.lines.push(line);
	}
	for (const [, span = ""] of prose.join("\n").matchAll(INLINE_CODE))
		readInline(span, routes, fields);
	return { routes, fields };
}

export function specDocumentPactFailures(
	pact: PactDocument,
	vocabulary: SpecVocabulary,
): readonly InteractionFailure[] {
	const failures: InteractionFailure[] = [];
	for (const interaction of pact.interactions)
		for (const reason of interactionReasons(interaction, vocabulary))
			failures.push({ description: interaction.description, reason });
	return failures;
}

function interactionReasons(
	interaction: PactInteraction,
	vocabulary: SpecVocabulary,
): readonly string[] {
	const { request, response } = interaction;
	const at = request.path.indexOf("?");
	const pathname = at === -1 ? request.path : request.path.slice(0, at);
	const query = at === -1 ? "" : request.path.slice(at + 1);
	const reasons: string[] = [];
	if (!vocabulary.routes.has(pathname))
		reasons.push(`${request.method} ${pathname} is not a route the spec names`);
	const undocumented = (names: Iterable<string>, where: string) => {
		for (const name of names)
			if (!vocabulary.fields.has(name))
				reasons.push(`${where} field ${name} is not named by the spec`);
	};
	undocumented(new URLSearchParams(query).keys(), "query");
	undocumented(bodyFieldNames(request.body), "request");
	undocumented(bodyFieldNames(response.body), `${response.status} response`);
	return reasons;
}

function bodyFieldNames<T>(body: T): readonly string[] {
	if (body === undefined || body === null) return [];
	if (isJsonString(body)) {
		const text = String(body).trim();
		if (text.startsWith("{") || text.startsWith("["))
			return bodyFieldNames(parseJsonText(text));
		return [...new URLSearchParams(text).keys()];
	}
	const names: string[] = [];
	const pending: unknown[] = [body];
	while (pending.length > 0) {
		const value = pending.pop();
		if (Array.isArray(value)) pending.push(...value);
		else if (isJsonObject(value))
			for (const [name, member] of Object.entries(value)) {
				names.push(name);
				pending.push(member);
			}
	}
	return names;
}

function readBlock(
	language: string,
	lines: readonly string[],
	routes: Set<string>,
	fields: Set<string>,
): void {
	const text = lines.join("\n");
	for (const [, key = ""] of text.matchAll(JSON_KEY)) fields.add(key);
	for (const [url] of text.matchAll(ABSOLUTE_URL)) addUrlRoute(url, routes);
	if (language !== "http") return;
	const first = lines.find((line) => line.trim().length > 0) ?? "";
	const request = REQUEST_LINE.exec(first.trim());
	if (request !== null) addTargetRoute(request[2] ?? "", routes);
	const blank = lines.findIndex((line) => line.trim().length === 0);
	if (blank === -1) return;
	for (const line of lines.slice(blank + 1)) {
		const pair = FORM_PAIR.exec(line.trim());
		if (pair !== null)
			for (const name of formNames(line.trim())) fields.add(name);
	}
}

function readInline(
	span: string,
	routes: Set<string>,
	fields: Set<string>,
): void {
	const trimmed = span.trim();
	const request = REQUEST_LINE.exec(trimmed);
	if (request !== null) addTargetRoute(request[2] ?? "", routes);
	else if (trimmed.startsWith("https://")) addUrlRoute(trimmed, routes);
	else if (trimmed.startsWith("/")) addTargetRoute(trimmed, routes);
	else if (FORM_PAIR.test(trimmed))
		for (const name of formNames(trimmed)) fields.add(name);
}

function formNames(text: string): readonly string[] {
	return text
		.split("&")
		.map((pair) => FORM_PAIR.exec(pair.trim())?.[1])
		.filter((name): name is string => name !== undefined);
}

function addTargetRoute(target: string, routes: Set<string>): void {
	const afterPlaceholder = target.slice(target.lastIndexOf(">") + 1);
	const pathname = afterPlaceholder.split("?")[0] ?? "";
	if (pathname.startsWith("/")) routes.add(pathname);
}

function addUrlRoute(raw: string, routes: Set<string>): void {
	const url = raw.replace(/[.,;:]+$/, "");
	if (!URL.canParse(url)) return;
	const { pathname } = new URL(url);
	if (pathname.length > 1) routes.add(pathname);
}
