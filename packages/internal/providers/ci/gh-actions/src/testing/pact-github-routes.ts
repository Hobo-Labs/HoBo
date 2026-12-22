import { readFileSync } from "node:fs";
import {
	cloneAsJson,
	isJsonArray,
	isJsonBoolean,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonValue,
} from "@hobo/core/json";
import {
	type PactDocument,
	type PactInteraction,
	parsePactDocument,
} from "@hobo/testing-contract-harness";

const PACT_FILE = new URL(
	"../../contracts/github-simulator-rest.pact.json",
	import.meta.url,
);

export const GITHUB_SIMULATOR_PACT: PactDocument = parsePactDocument(
	JSON.parse(readFileSync(PACT_FILE, "utf8")),
	PACT_FILE.pathname,
);

const ROUTE_DESCRIPTION = /^(GET|POST|PUT|PATCH|DELETE) (\/\S*):/u;
const WEBHOOK_DESCRIPTION = /^POST \{webhook\} (\S+) (\S+):/u;
const NOT_FOUND = 404;

export type GithubRoute = Readonly<{
	method: string;
	template: string;
	pattern: RegExp;
	query: ReadonlySet<string>;
	interactions: readonly PactInteraction[];
}>;

export type FidelityViolation = Readonly<{
	method: string;
	path: string;
	route: string | undefined;
	detail: string;
}>;

function templatePattern(template: string): RegExp {
	const source = template
		.split(/(\{\w+\})/u)
		.map((part) => {
			const parameter = /^\{(\w+)\}$/u.exec(part)?.[1];
			if (parameter === undefined)
				return part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
			if (parameter === "path" || parameter === "ref") return ".+";
			if (parameter.endsWith("_id") || parameter === "attempt_number")
				return "\\d+";
			return "[^/]+";
		})
		.join("");
	return new RegExp(`^${source}$`, "u");
}

function queryNames(path: string): string[] {
	const at = path.indexOf("?");
	return at < 0 ? [] : [...new URLSearchParams(path.slice(at + 1)).keys()];
}

function buildRoutes(pact: PactDocument): readonly GithubRoute[] {
	const byRoute = new Map<string, PactInteraction[]>();
	for (const interaction of pact.interactions) {
		const matched = ROUTE_DESCRIPTION.exec(interaction.description);
		if (!matched) continue;
		const key = `${matched[1]} ${matched[2]}`;
		byRoute.set(key, [...(byRoute.get(key) ?? []), interaction]);
	}
	return [...byRoute].map(([key, interactions]) => {
		const [method = "", template = ""] = key.split(" ");
		return {
			method,
			template,
			pattern: templatePattern(template),
			query: new Set(
				interactions.flatMap((interaction) =>
					queryNames(interaction.request.path),
				),
			),
			interactions,
		};
	});
}

export const GITHUB_ROUTES: readonly GithubRoute[] = buildRoutes(
	GITHUB_SIMULATOR_PACT,
);

const GENERIC_NOT_FOUND = GITHUB_SIMULATOR_PACT.interactions.find(
	(interaction) => interaction.response.status === NOT_FOUND,
);

export function githubRoute(
	method: string,
	pathname: string,
): GithubRoute | undefined {
	return GITHUB_ROUTES.find(
		(route) => route.method === method && route.pattern.test(pathname),
	);
}

function kind(value: JsonValue): string {
	if (value === null) return "null";
	if (isJsonArray(value)) return "array";
	if (isJsonObject(value)) return "object";
	if (isJsonString(value)) return "string";
	if (isJsonNumber(value)) return "number";
	return isJsonBoolean(value) ? "boolean" : "null";
}

function recordedJson<T>(body: T): JsonValue | undefined {
	return body === undefined ? undefined : cloneAsJson(body);
}

function overlay(
	recorded: JsonValue,
	produced: JsonValue,
	at: string,
	problems: string[],
): JsonValue {
	if (recorded === null || produced === null) return produced;
	if (kind(recorded) !== kind(produced)) {
		problems.push(
			`${at} is ${kind(produced)}, but GitHub documents ${kind(recorded)}`,
		);
		return produced;
	}
	if (isJsonArray(recorded) && isJsonArray(produced))
		return produced.map((item, index) =>
			overlay(recorded[0] ?? null, item, `${at}[${index}]`, problems),
		);
	if (isJsonObject(recorded) && isJsonObject(produced)) {
		const documented = new Map(Object.entries(recorded));
		const laid = new Map(documented);
		for (const [key, value] of Object.entries(produced)) {
			const template = documented.get(key);
			if (template === undefined) {
				problems.push(`${at}.${key} is not documented`);
				continue;
			}
			laid.set(key, overlay(template, value, `${at}.${key}`, problems));
		}
		return Object.fromEntries(laid);
	}
	return produced;
}

function recordedRequestBody(route: GithubRoute): JsonValue | undefined {
	const recorded = route.interactions.find(
		(interaction) => interaction.request.body !== undefined,
	);
	return recordedJson(recorded?.request.body);
}

export function requestViolations(
	route: GithubRoute,
	url: URL,
	body: string,
): string[] {
	const problems: string[] = [];
	for (const name of new Set(url.searchParams.keys()))
		if (!route.query.has(name))
			problems.push(`query parameter ${name} is not documented`);
	if (body === "") return problems;
	const recorded = recordedRequestBody(route);
	if (recorded === undefined) {
		problems.push("the route documents no request body");
		return problems;
	}
	const parsed = parseJsonValue(body);
	if (parsed === null && body.trim() !== "null") {
		problems.push("the request body is not JSON");
		return problems;
	}
	overlay(recorded, parsed, "$request", problems);
	return problems;
}

function interactionFor(
	route: GithubRoute,
	status: number,
): PactInteraction | undefined {
	return (
		route.interactions.find(
			(interaction) => interaction.response.status === status,
		) ?? (status === NOT_FOUND ? GENERIC_NOT_FOUND : undefined)
	);
}

export type DocumentedResponse = Readonly<{
	response: Response;
	problems: readonly string[];
}>;

export async function documentedResponse(
	route: GithubRoute,
	produced: Response,
): Promise<DocumentedResponse> {
	const interaction = interactionFor(route, produced.status);
	if (interaction === undefined)
		return {
			response: produced,
			problems: [`status ${produced.status} is not documented`],
		};
	const recorded = recordedJson(interaction.response.body);
	const isJson = (produced.headers.get("content-type") ?? "").includes(
		"application/json",
	);
	if (!isJson || recorded === undefined || isJsonString(recorded))
		return { response: produced, problems: [] };
	const problems: string[] = [];
	const laid = overlay(
		recorded,
		parseJsonValue(await produced.text()),
		"$",
		problems,
	);
	return {
		response: Response.json(laid, {
			status: produced.status,
			headers: produced.headers,
		}),
		problems,
	};
}

export function documentedWebhook(
	event: string,
	action: string,
	produced: JsonObject,
): string {
	const interaction = GITHUB_SIMULATOR_PACT.interactions.find((candidate) => {
		const matched = WEBHOOK_DESCRIPTION.exec(candidate.description);
		return matched?.[1] === event && matched[2] === action;
	});
	if (interaction === undefined)
		throw new Error(`GitHub documents no ${event} ${action} webhook`);
	const problems: string[] = [];
	const laid = overlay(
		recordedJson(interaction.request.body) ?? null,
		produced,
		"$",
		problems,
	);
	if (problems.length > 0)
		throw new Error(
			`the ${event} ${action} webhook carries fields GitHub does not document: ${problems.join("; ")}`,
		);
	return JSON.stringify(laid);
}
