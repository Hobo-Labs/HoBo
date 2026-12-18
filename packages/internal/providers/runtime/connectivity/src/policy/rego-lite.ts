import {
	allowDecision,
	denyDecision,
	type PolicyDecision,
	type PolicyRequest,
} from "@hobo/core";
import { parseIsolationClass } from "@hobo/fleet-network";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "@hobo/fleet-network/json";

const REGO_LITE_ENGINE_ID = "hobo.policy.opa-rego/v1" as const;

export interface RegoLiteWhen {
	readonly sameTenant?: boolean;
	readonly sameEnv?: boolean;
	readonly subjectTagsAny?: readonly string[];
	readonly subjectTagsAll?: readonly string[];
	readonly resourceKinds?: readonly string[];
	readonly resourceShared?: boolean;
	readonly actions?: readonly string[];
}

function stringList(value: JsonValue, path: string): readonly string[] {
	if (!Array.isArray(value) || !value.every(isJsonString)) {
		throw new TypeError(`${path} must be an array of strings`);
	}
	return value;
}

function booleanFlag(value: JsonValue, path: string): boolean {
	if (value !== true && value !== false) {
		throw new TypeError(`${path} must be a boolean`);
	}
	return value;
}

const REGO_LITE_WHEN_KEYS: ReadonlySet<string> = new Set<keyof RegoLiteWhen>([
	"sameTenant",
	"sameEnv",
	"subjectTagsAny",
	"subjectTagsAll",
	"resourceKinds",
	"resourceShared",
	"actions",
]);

function optional<T>(
	when: JsonObject,
	key: keyof RegoLiteWhen,
	path: string,
	parse: (value: JsonValue, path: string) => T,
): T | undefined {
	const value = when[key];
	return value === undefined ? undefined : parse(value, `${path}.${key}`);
}

function parseRegoLiteWhen(value: JsonValue, path: string): RegoLiteWhen {
	if (value === null || !isJsonObject(value)) {
		throw new TypeError(`${path} must be an object`);
	}
	for (const key of Object.keys(value)) {
		if (!REGO_LITE_WHEN_KEYS.has(key)) {
			throw new TypeError(`${path}.${key} is not a rego-lite predicate`);
		}
	}
	const sameTenant = optional(value, "sameTenant", path, booleanFlag);
	const sameEnv = optional(value, "sameEnv", path, booleanFlag);
	const subjectTagsAny = optional(value, "subjectTagsAny", path, stringList);
	const subjectTagsAll = optional(value, "subjectTagsAll", path, stringList);
	const resourceKinds = optional(value, "resourceKinds", path, stringList);
	const resourceShared = optional(value, "resourceShared", path, booleanFlag);
	const actions = optional(value, "actions", path, stringList);
	return {
		...(sameTenant === undefined ? undefined : { sameTenant }),
		...(sameEnv === undefined ? undefined : { sameEnv }),
		...(subjectTagsAny === undefined ? undefined : { subjectTagsAny }),
		...(subjectTagsAll === undefined ? undefined : { subjectTagsAll }),
		...(resourceKinds === undefined ? undefined : { resourceKinds }),
		...(resourceShared === undefined ? undefined : { resourceShared }),
		...(actions === undefined ? undefined : { actions }),
	};
}

export interface RegoLiteRule {
	readonly effect: "allow" | "deny";
	readonly actions?: readonly string[];
	readonly when?: RegoLiteWhen;
	readonly reason?: string;
}

export interface RegoLiteDocument {
	readonly default?: "allow" | "deny";
	readonly rules: readonly RegoLiteRule[];
}

export function parseRegoLiteDocument(raw: JsonValue): RegoLiteDocument {
	if (raw === null || !isJsonObject(raw)) {
		throw new TypeError("rego-lite document must be an object");
	}
	const obj = raw as JsonObject;
	if (!Array.isArray(obj.rules)) {
		throw new TypeError("rego-lite.rules must be an array");
	}
	const rules: RegoLiteRule[] = obj.rules.map((r, i) => {
		if (!r || !isJsonObject(r)) {
			throw new TypeError(`rego-lite.rules[${i}] must be an object`);
		}
		const rule = r as JsonObject;
		if (rule.effect !== "allow" && rule.effect !== "deny") {
			throw new TypeError(`rego-lite.rules[${i}].effect must be allow|deny`);
		}
		return {
			effect: rule.effect,
			...(rule.actions === undefined
				? undefined
				: {
						actions: stringList(rule.actions, `rego-lite.rules[${i}].actions`),
					}),
			...(rule.when === undefined
				? undefined
				: { when: parseRegoLiteWhen(rule.when, `rego-lite.rules[${i}].when`) }),
			...(isJsonString(rule.reason) ? { reason: rule.reason } : undefined),
		};
	});
	return {
		rules,
		...(obj.default === "allow" || obj.default === "deny"
			? { default: obj.default }
			: undefined),
	};
}

export function evaluateRegoLite(
	doc: RegoLiteDocument,
	request: PolicyRequest,
	engineId: string = REGO_LITE_ENGINE_ID,
): PolicyDecision {
	for (const rule of doc.rules) {
		if (!actionMatches(rule.actions ?? rule.when?.actions, request.action)) {
			continue;
		}
		if (!whenMatches(rule.when, request)) {
			continue;
		}
		const reason = rule.reason ?? `rego-lite rule ${rule.effect}`;
		return rule.effect === "allow"
			? allowDecision(engineId, request, [reason])
			: denyDecision(engineId, request, [reason]);
	}
	const def = doc.default ?? "deny";
	return def === "allow"
		? allowDecision(engineId, request, ["rego-lite default allow"])
		: denyDecision(engineId, request, ["rego-lite default deny"]);
}

function actionMatches(
	actions: readonly string[] | undefined,
	action: string,
): boolean {
	if (!actions || actions.length === 0) return true;
	return actions.some((a) => a === "*" || a === action);
}

function whenMatches(
	when: RegoLiteWhen | undefined,
	request: PolicyRequest,
): boolean {
	if (!when) return true;
	const sameTenant = request.subject.tenantId === request.resource.tenantId;
	if (when.sameTenant === true && !sameTenant) return false;
	if (when.sameTenant === false && sameTenant) return false;

	const subjectEnv = parseIsolationClass(request.subject.tags);
	const resourceEnv = parseIsolationClass(request.resource.tags ?? []);
	const sameEnv =
		subjectEnv !== null && resourceEnv !== null && subjectEnv === resourceEnv;
	if (when.sameEnv === true && !sameEnv) return false;
	if (when.sameEnv === false && sameEnv) return false;

	const shared =
		request.resource.tags?.includes("shared:true") === true ||
		request.resource.attributes?.shared === "true";
	if (when.resourceShared === true && !shared) return false;
	if (when.resourceShared === false && shared) return false;

	if (when.resourceKinds && when.resourceKinds.length > 0) {
		if (!when.resourceKinds.includes(request.resource.kind)) return false;
	}
	if (when.subjectTagsAny && when.subjectTagsAny.length > 0) {
		if (!when.subjectTagsAny.some((t) => request.subject.tags.includes(t))) {
			return false;
		}
	}
	if (when.subjectTagsAll && when.subjectTagsAll.length > 0) {
		if (!when.subjectTagsAll.every((t) => request.subject.tags.includes(t))) {
			return false;
		}
	}
	return true;
}

export const HOBO_DEFAULT_POLICY_DOCUMENT: RegoLiteDocument = {
	default: "deny",
	rules: [
		{
			effect: "allow",
			actions: ["*"],
			when: { subjectTagsAny: ["role:admin"], sameEnv: true },
			reason: "admin role same-env",
		},
		{
			effect: "allow",
			when: { sameTenant: true, sameEnv: true },
			reason: "same-tenant same-env",
		},
		{
			effect: "allow",
			when: { resourceShared: true, sameEnv: true },
			reason: "shared-resource same-env",
		},
	],
};

export const ENV_NETWORK_ISOLATION_REGO_DOCUMENT: RegoLiteDocument = {
	default: "deny",
	rules: [
		{
			effect: "allow",
			when: { sameTenant: true, sameEnv: true },
			reason: "env-isolation: same-tenant same-env",
		},
	],
};
