import {
	isJsonBoolean,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonText,
} from "./json.js";
import type { PactDocument, PactInteraction } from "./pact.js";
import type { InteractionFailure } from "./verify.js";

const JSON_MEDIA_TYPE = "application/json";

type Operation = Readonly<{
	template: string;
	pathItem: JsonObject;
	operation: JsonObject;
}>;

export function openApiPactFailures(
	pact: PactDocument,
	document: JsonValue,
): readonly InteractionFailure[] {
	const root = objectOf(document);
	const failures: InteractionFailure[] = [];
	for (const interaction of pact.interactions) {
		for (const reason of interactionReasons(interaction, root))
			failures.push({ description: interaction.description, reason });
	}
	return failures;
}

export type OpenApiPin = Readonly<{
	url: string;
	retrievedAt: string;
	sha256: string;
}>;

export function pinOpenApiOperations(
	document: JsonValue,
	pacts: readonly PactDocument[],
	pin: OpenApiPin,
): JsonObject {
	const root = objectOf(document);
	const kept = new Map<string, Map<string, JsonValue>>();
	for (const pact of pacts) {
		for (const interaction of pact.interactions) {
			const found = findOperation(root, interaction);
			if (found === undefined) continue;
			const methods = kept.get(found.template) ?? new Map();
			methods.set(interaction.request.method.toLowerCase(), found.operation);
			const shared = found.pathItem.parameters;
			if (shared !== undefined) methods.set("parameters", shared);
			kept.set(found.template, methods);
		}
	}
	const paths: JsonObject = Object.fromEntries(
		[...kept]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([template, methods]) => [
				template,
				Object.fromEntries([...methods].sort(([a], [b]) => a.localeCompare(b))),
			]),
	);
	const pinned: JsonObject = {
		openapi: root.openapi ?? "3.0.3",
		info: {
			...objectOf(root.info ?? {}),
			"x-hobo-pin": { ...pin },
		},
		paths,
	};
	const components = referencedComponents(root, paths);
	if (components.size === 0) return withoutExamples(pinned);
	return withoutExamples({
		...pinned,
		components: Object.fromEntries(
			[...components]
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([section, members]) => [
					section,
					Object.fromEntries(
						[...members].sort(([a], [b]) => a.localeCompare(b)),
					),
				]),
		),
	});
}

const EXAMPLE_KEYS = new Set(["example", "examples"]);

function withoutExamples(value: JsonObject): JsonObject {
	const strip = (member: JsonValue, named: boolean): JsonValue => {
		if (Array.isArray(member))
			return member.map((entry) => strip(entry, false));
		if (!isJsonObject(member)) return member;
		return Object.fromEntries(
			Object.entries(member)
				.filter(([key]) => named || !EXAMPLE_KEYS.has(key))
				.map(([key, entry]) => [
					key,
					strip(entry, !named && key === "properties"),
				]),
		);
	};
	return objectOf(strip(value, false));
}

function interactionReasons(
	interaction: PactInteraction,
	root: JsonObject,
): readonly string[] {
	const { request, response } = interaction;
	const found = findOperation(root, interaction);
	const [pathname = "", query = ""] = splitTarget(request.path);
	if (found === undefined)
		return [`${request.method} ${pathname} is not a documented operation`];
	const reasons: string[] = [];
	const operationName = `${request.method} ${found.template}`;
	reasons.push(...queryReasons(root, found, query, operationName));
	if (request.body !== undefined) {
		const schema = mediaSchema(root, found.operation.requestBody);
		if (schema === undefined)
			reasons.push(`${operationName} documents no JSON request body`);
		else
			reasons.push(
				...schemaReasons(root, schema, jsonOf(request.body), "request body $"),
			);
	}
	const responses = objectOf(found.operation.responses ?? {});
	const status = String(response.status);
	const documented =
		responses[status] ?? responses[`${status[0]}XX`] ?? responses.default;
	if (documented === undefined) {
		reasons.push(`${operationName} documents no ${status} response`);
		return reasons;
	}
	if (response.body !== undefined) {
		const schema = mediaSchema(root, documented);
		if (schema === undefined)
			reasons.push(
				`${operationName} documents no JSON body for its ${status} response`,
			);
		else
			reasons.push(
				...schemaReasons(
					root,
					schema,
					jsonOf(response.body),
					`${status} response body $`,
				),
			);
	}
	return reasons;
}

function findOperation(
	root: JsonObject,
	interaction: PactInteraction,
): Operation | undefined {
	const [pathname = ""] = splitTarget(interaction.request.path);
	const segments = pathname.split("/");
	const method = interaction.request.method.toLowerCase();
	let best: (Operation & { literal: number }) | undefined;
	for (const [template, item] of Object.entries(objectOf(root.paths ?? {}))) {
		const pathItem = objectOf(item);
		const operation = pathItem[method];
		if (!isJsonObject(operation)) continue;
		const literal = literalMatch(template.split("/"), segments);
		if (
			literal === undefined ||
			(best !== undefined && literal <= best.literal)
		)
			continue;
		best = { template, pathItem, operation, literal };
	}
	return best;
}

function literalMatch(
	template: readonly string[],
	actual: readonly string[],
): number | undefined {
	if (template.length !== actual.length) return undefined;
	let literal = 0;
	for (const [index, part] of template.entries()) {
		const segment = actual[index] ?? "";
		if (/^\{[^}]+\}$/.test(part)) {
			if (segment === "") return undefined;
			continue;
		}
		if (part !== segment) return undefined;
		literal += 1;
	}
	return literal;
}

function splitTarget(target: string): readonly [string, string] {
	const at = target.indexOf("?");
	return at === -1 ? [target, ""] : [target.slice(0, at), target.slice(at + 1)];
}

function queryReasons(
	root: JsonObject,
	found: Operation,
	query: string,
	operationName: string,
): readonly string[] {
	const declared = new Map<string, boolean>();
	for (const list of [found.pathItem.parameters, found.operation.parameters]) {
		for (const entry of Array.isArray(list) ? list : []) {
			const parameter = objectOf(resolve(root, entry));
			if (parameter.in === "query" && isJsonString(parameter.name))
				declared.set(parameter.name, parameter.required === true);
		}
	}
	const sent = new Set(new URLSearchParams(query).keys());
	const reasons: string[] = [];
	for (const name of sent)
		if (!declared.has(name))
			reasons.push(`${operationName} documents no query parameter ${name}`);
	for (const [name, required] of declared)
		if (required && !sent.has(name))
			reasons.push(`${operationName} requires query parameter ${name}`);
	return reasons;
}

function mediaSchema(
	root: JsonObject,
	holder: JsonValue | undefined,
): JsonValue | undefined {
	if (holder === undefined) return undefined;
	const content = objectOf(resolve(root, holder)).content;
	if (!isJsonObject(content)) return undefined;
	const media = content[JSON_MEDIA_TYPE];
	return isJsonObject(media) ? media.schema : undefined;
}

function schemaReasons(
	root: JsonObject,
	schemaValue: JsonValue,
	value: JsonValue,
	at: string,
): readonly string[] {
	const schema = objectOf(resolve(root, schemaValue));
	const reasons: string[] = [];
	for (const part of arrayOf(schema.allOf))
		reasons.push(...schemaReasons(root, part, value, at));
	for (const keyword of ["anyOf", "oneOf"] as const) {
		const branches = arrayOf(schema[keyword]);
		if (branches.length === 0) continue;
		const outcomes = branches.map((branch) =>
			schemaReasons(root, branch, value, at),
		);
		const passing = outcomes.filter((outcome) => outcome.length === 0).length;
		if (passing === 0) {
			const scored = branches.map((branch, index) => ({
				shared: sharedKeys(root, branch, value),
				reasons: outcomes[index] ?? [],
			}));
			const closest = scored.reduce((a, b) =>
				b.shared > a.shared ||
				(b.shared === a.shared && b.reasons.length < a.reasons.length)
					? b
					: a,
			);
			reasons.push(...closest.reasons);
		} else if (keyword === "oneOf" && passing > 1)
			reasons.push(`${at} matches more than one oneOf schema`);
	}
	if (value === null) {
		const allowed =
			schema.nullable === true ||
			arrayOf(schema.type).includes("null") ||
			arrayOf(schema.enum).includes(null) ||
			(schema.type === undefined && schema.enum === undefined);
		if (!allowed)
			reasons.push(`${at} is null, which the schema does not allow`);
		return reasons;
	}
	const types = isJsonString(schema.type)
		? [schema.type]
		: arrayOf(schema.type);
	if (types.length > 0 && !types.some((type) => hasType(value, type)))
		reasons.push(`${at} is ${kindOf(value)}, not ${types.join(" or ")}`);
	const enumerated = arrayOf(schema.enum);
	if (
		enumerated.length > 0 &&
		!enumerated.some(
			(member) => JSON.stringify(member) === JSON.stringify(value),
		)
	)
		reasons.push(`${at} is not one of the documented values`);
	if (Array.isArray(value) && schema.items !== undefined) {
		for (const [index, element] of value.entries())
			reasons.push(
				...schemaReasons(root, schema.items, element, `${at}[${index}]`),
			);
	}
	if (isJsonObject(value))
		reasons.push(...objectReasons(root, schema, value, at));
	return reasons;
}

function objectReasons(
	root: JsonObject,
	schema: JsonObject,
	value: JsonObject,
	at: string,
): readonly string[] {
	const reasons: string[] = [];
	const properties = isJsonObject(schema.properties) ? schema.properties : {};
	for (const name of arrayOf(schema.required))
		if (isJsonString(name) && !Object.hasOwn(value, name))
			reasons.push(`${at}.${name} is required but missing`);
	for (const [name, member] of Object.entries(value)) {
		const declared = Object.hasOwn(properties, name)
			? properties[name]
			: undefined;
		if (declared !== undefined)
			reasons.push(...schemaReasons(root, declared, member, `${at}.${name}`));
		else if (schema.additionalProperties === false)
			reasons.push(`${at}.${name} is not documented`);
		else if (isJsonObject(schema.additionalProperties))
			reasons.push(
				...schemaReasons(
					root,
					schema.additionalProperties,
					member,
					`${at}.${name}`,
				),
			);
	}
	return reasons;
}

function sharedKeys(
	root: JsonObject,
	schemaValue: JsonValue,
	value: JsonValue,
): number {
	const properties = objectOf(resolve(root, schemaValue)).properties;
	if (!isJsonObject(value) || !isJsonObject(properties)) return 0;
	return Object.keys(value).filter((key) => Object.hasOwn(properties, key))
		.length;
}

function hasType(value: JsonValue, type: JsonValue): boolean {
	switch (type) {
		case "string":
			return isJsonString(value);
		case "number":
			return isJsonNumber(value);
		case "integer":
			return Number.isInteger(value);
		case "boolean":
			return isJsonBoolean(value);
		case "array":
			return Array.isArray(value);
		case "object":
			return isJsonObject(value);
		default:
			return false;
	}
}

function kindOf(value: JsonValue): string {
	if (Array.isArray(value)) return "array";
	if (isJsonObject(value)) return "object";
	if (isJsonString(value)) return "string";
	if (isJsonNumber(value)) return "number";
	return value === null ? "null" : "boolean";
}

function resolve(root: JsonObject, value: JsonValue): JsonValue {
	let current = value;
	const seen = new Set<string>();
	for (let ref = refOf(current); ref !== undefined; ref = refOf(current)) {
		if (!ref.startsWith("#/") || seen.has(ref))
			throw new Error(`unresolvable OpenAPI reference ${ref}`);
		seen.add(ref);
		current = pointer(root, ref);
	}
	return current;
}

function pointer(root: JsonObject, ref: string): JsonValue {
	let current: JsonValue = root;
	for (const raw of ref.slice(2).split("/")) {
		const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
		const next: JsonValue | undefined = isJsonObject(current)
			? current[key]
			: undefined;
		if (next === undefined)
			throw new Error(`unresolvable OpenAPI reference ${ref}`);
		current = next;
	}
	return current;
}

function referencedComponents(
	root: JsonObject,
	start: JsonValue,
): ReadonlyMap<string, ReadonlyMap<string, JsonValue>> {
	const components = new Map<string, Map<string, JsonValue>>();
	const pending: JsonValue[] = [start];
	const seen = new Set<string>();
	while (pending.length > 0) {
		const value = pending.pop();
		if (Array.isArray(value)) pending.push(...value);
		else if (isJsonObject(value)) {
			const ref = refOf(value);
			if (ref !== undefined && !seen.has(ref)) {
				seen.add(ref);
				const [, section, name] =
					/^#\/components\/([^/]+)\/([^/]+)$/.exec(ref) ?? [];
				if (section === undefined || name === undefined)
					throw new Error(`unsupported OpenAPI reference ${ref}`);
				const target = pointer(root, ref);
				const members = components.get(section) ?? new Map();
				members.set(name, target);
				components.set(section, members);
				pending.push(target);
			}
			pending.push(...Object.values(value));
		}
	}
	return components;
}

function refOf(value: JsonValue | undefined): string | undefined {
	const ref = isJsonObject(value) ? value.$ref : undefined;
	return isJsonString(ref) ? String(ref) : undefined;
}

function jsonOf<T>(value: T): JsonValue {
	return parseJsonText(JSON.stringify(value));
}

function objectOf(value: JsonValue): JsonObject {
	if (!isJsonObject(value)) throw new Error("OpenAPI document is malformed");
	return value;
}

function arrayOf(value: JsonValue | undefined): readonly JsonValue[] {
	return Array.isArray(value) ? value : [];
}
