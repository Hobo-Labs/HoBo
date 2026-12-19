import { readFileSync } from "node:fs";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonValue,
	parseJsonValue,
} from "@hobo/core/json";

export interface BodyMatcher {
	readonly match: "number" | "regex";
	readonly regex?: RegExp;
}

export interface BodyRule {
	readonly path: string;
	readonly matchers: readonly BodyMatcher[];
}

export interface InteractionBodyRules {
	readonly description: string;
	readonly method: string;
	readonly path: string;
	readonly body: JsonValue | undefined;
	readonly rules: readonly BodyRule[];
}

export function loadPactBodyRules(pactFile: string): InteractionBodyRules[] {
	const document = parseJsonValue(readFileSync(pactFile, "utf8"));
	if (!isJsonObject(document) || !isJsonArray(document.interactions)) {
		throw new Error(`${pactFile} declares no interactions`);
	}
	return document.interactions.flatMap((interaction) => {
		if (!isJsonObject(interaction) || !isJsonObject(interaction.request)) {
			throw new Error(`${pactFile} has a malformed interaction`);
		}
		const { request } = interaction;
		const rules = bodyRulesOf(interaction.matchingRules);
		if (
			rules.length === 0 ||
			!isJsonString(interaction.description) ||
			!isJsonString(request.method) ||
			!isJsonString(request.path)
		) {
			return [];
		}
		return [
			{
				description: interaction.description,
				method: request.method,
				path: request.path,
				body: request.body,
				rules,
			},
		];
	});
}

export function bodyRuleViolations(
	rules: readonly BodyRule[],
	body: JsonValue | undefined,
): string[] {
	return rules.flatMap((rule) => {
		const values = valuesAt(rule.path, body);
		if (values.length === 0) return [`${rule.path}: no value`];
		return values.flatMap((value) =>
			rule.matchers
				.filter((matcher) => !matches(matcher, value))
				.map(
					(matcher) =>
						`${rule.path}: ${JSON.stringify(value)} fails ${matcher.match}${matcher.regex ? ` ${matcher.regex.source}` : ""}`,
				),
		);
	});
}

function bodyRulesOf(matchingRules: JsonValue | undefined): BodyRule[] {
	if (!isJsonObject(matchingRules) || !isJsonObject(matchingRules.request)) {
		return [];
	}
	const body = matchingRules.request.body;
	if (!isJsonObject(body)) return [];
	return Object.entries(body).map(([path, rule]) => {
		if (!isJsonObject(rule) || !isJsonArray(rule.matchers)) {
			throw new Error(`matching rule ${path} has no matchers`);
		}
		if (rule.combine !== undefined && rule.combine !== "AND") {
			throw new Error(`matching rule ${path} must combine with AND`);
		}
		return { path, matchers: rule.matchers.map(parseMatcher) };
	});
}

function parseMatcher(matcher: JsonValue): BodyMatcher {
	if (isJsonObject(matcher) && matcher.match === "number") {
		return { match: "number" };
	}
	if (
		isJsonObject(matcher) &&
		matcher.match === "regex" &&
		isJsonString(matcher.regex)
	) {
		return { match: "regex", regex: new RegExp(matcher.regex, "u") };
	}
	throw new Error(`unsupported matcher ${JSON.stringify(matcher)}`);
}

function matches(matcher: BodyMatcher, value: JsonValue): boolean {
	if (matcher.match === "number") return isJsonNumber(value);
	return (
		(isJsonNumber(value) || isJsonString(value)) &&
		matcher.regex !== undefined &&
		matcher.regex.test(String(value))
	);
}

function valuesAt(path: string, body: JsonValue | undefined): JsonValue[] {
	if (!path.startsWith("$"))
		throw new Error(`matching rule ${path} is not rooted at $`);
	const segments = path.slice(1).match(/\.[^.[]+|\[\*\]/gu) ?? [];
	if (segments.join("") !== path.slice(1)) {
		throw new Error(`unsupported matching rule path ${path}`);
	}
	return segments.reduce<JsonValue[]>(
		(current, segment) =>
			current.flatMap((value) => {
				if (segment === "[*]") return isJsonArray(value) ? value : [];
				if (!isJsonObject(value)) return [];
				if (segment === ".*") return Object.values(value);
				const key = segment.slice(1);
				return Object.hasOwn(value, key) && value[key] !== undefined
					? [value[key]]
					: [];
			}),
		body === undefined ? [] : [body],
	);
}
