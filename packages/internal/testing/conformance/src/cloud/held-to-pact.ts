import { readdirSync, readFileSync } from "node:fs";
import type {
	HttpTransport,
	TransportRequest,
	TransportResponse,
} from "@hobo/core";
import {
	type JsonValue,
	parseJsonObject,
	parseJsonValue,
} from "@hobo/core/json";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "@hobo/core/json-value";

interface Recorded {
	readonly method: string;
	readonly segments: readonly string[];
	readonly status: number;
	readonly body: JsonValue | undefined;
}

function segmentsOf(path: string): string[] {
	return new URL(path, "https://provider.invalid").pathname.split("/").slice(1);
}

function kindOf(value: JsonValue): string {
	if (value === null) return "null";
	if (isJsonArray(value)) return "array";
	if (isJsonObject(value)) return "object";
	if (isJsonString(value)) return "string";
	return isJsonNumber(value) ? "number" : "boolean";
}

function mismatch(
	recorded: JsonValue | undefined,
	answered: string,
): string | undefined {
	if (recorded === undefined)
		return answered === "" ? undefined : "a body where none is recorded";
	if (isJsonString(recorded)) return undefined;
	const body = answered === "" ? null : parseJsonValue(answered);
	if (kindOf(body) !== kindOf(recorded))
		return `a body of type ${kindOf(body)}, not ${kindOf(recorded)}`;
	if (!isJsonObject(recorded) || !isJsonObject(body)) return undefined;
	const answers = new Map(Object.entries(body));
	for (const [key, value] of Object.entries(recorded)) {
		const found = answers.get(key);
		if (found === undefined) return `no ${key}`;
		if (value !== null && found !== null && kindOf(found) !== kindOf(value))
			return `${key} of type ${kindOf(found)}, not ${kindOf(value)}`;
	}
	return undefined;
}

function recordedIn(contracts: URL): Recorded[] {
	return readdirSync(contracts)
		.filter((name) => name.endsWith(".pact.json"))
		.map((name) =>
			parseJsonObject(readFileSync(new URL(name, contracts), "utf8")),
		)
		.flatMap(({ interactions }) =>
			isJsonArray(interactions) ? interactions : [],
		)
		.flatMap((interaction) => {
			if (!isJsonObject(interaction)) return [];
			const { request, response } = interaction;
			if (!isJsonObject(request) || !isJsonObject(response)) return [];
			const { method, path } = request;
			const { status, body } = response;
			return isJsonString(method) && isJsonString(path) && isJsonNumber(status)
				? [{ method, segments: segmentsOf(path), status, body }]
				: [];
		});
}

export function heldToPact(
	contracts: URL,
	answer: HttpTransport,
): HttpTransport {
	const recorded = recordedIn(contracts);
	const known = new Set(
		recorded.flatMap(({ segments }) =>
			segments.map((segment, index) => `${index}/${segment}`),
		),
	);

	function check(request: TransportRequest, response: TransportResponse) {
		if (response.status < 200 || response.status > 299) return;
		const segments = segmentsOf(request.url);
		const reasons = recorded
			.filter(
				(entry) =>
					entry.method === request.method &&
					entry.status >= 200 &&
					entry.status <= 299 &&
					entry.segments.length === segments.length &&
					segments.every(
						(segment, index) =>
							segment === entry.segments[index] ||
							!known.has(`${index}/${segment}`),
					),
			)
			.map((entry) =>
				entry.status === response.status
					? mismatch(entry.body, response.body)
					: `status ${response.status}, not ${entry.status}`,
			);
		if (reasons.includes(undefined)) return;
		throw new Error(
			`The fake answers ${request.method} ${new URL(request.url).pathname} with ${
				reasons.length === 0
					? "success, and no pact records that call"
					: [...new Set(reasons)].join(" or ")
			}.`,
		);
	}

	return async (request) => {
		const response = await answer(request);
		check(request, response);
		return response;
	};
}
