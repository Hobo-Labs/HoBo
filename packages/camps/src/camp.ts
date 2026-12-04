/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-conditional-empty-object-spread, anti-slop/no-known-value-widening, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type -- SAFETY: Camp authoring accepts untyped input at the package boundary. */
import { type CampTier, isCampTier } from "@hobo/core";
import { must } from "@hobo/core/total-access";
import {
	type Camp,
	type CampConfig,
	type CampContract,
	EMPTY_RESOLVER_CONFIG,
	type JsonValue,
	type PrimitiveResolverConfig,
	type ResolverPin,
	type ResourceMappingRule,
	TOPOLOGY_CONTRACT_VERSION,
} from "./types.js";

export const CAMP_PROVIDER_SELECTION_FORBIDDEN =
	"camp-provider-selection-forbidden" as const;
export const CAMP_BINDLE_OWNERSHIP_FORBIDDEN =
	"camp-bindle-ownership-forbidden" as const;

/**
 * Author a provider-neutral Camp. Camps do not own Bindles and do not select
 * cloud providers — those belong on Yard attachment / Bindle deployment requests.
 */
export function camp(name: string, config: CampConfig): Camp {
	requireName("camp name", name);
	if (!isPlainObject(config)) {
		throw new TypeError(
			"camp config must be an object with an explicit envType",
		);
	}

	if (config.bindle !== undefined) {
		throw Object.assign(
			new Error(
				"Camp must not own a Bindle. Attach the Bindle via a deployment request to a Yard/Camp.",
			),
			{
				code: CAMP_BINDLE_OWNERSHIP_FORBIDDEN,
				remediation:
					"Use camp(name, { envType, require, prefer, labels }) and deploy(bindle, { yard, camp }).",
			},
		);
	}

	if (
		config.defaultProvider !== undefined ||
		config.tiers !== undefined ||
		config.bindings !== undefined
	) {
		throw Object.assign(
			new Error(
				"Camp must not select a cloud provider. Provider selection belongs on a Yard.",
			),
			{
				code: CAMP_PROVIDER_SELECTION_FORBIDDEN,
				remediation:
					"Declare yard(name, { provider, camps: [camp(...)] }) and map resources within that provider.",
			},
		);
	}

	const env = name.includes("/")
		? must(name.split("/").pop(), "name.split('/').pop()")
		: name;
	requireName("camp env", env);
	const envType = requireCampEnvironmentType(config.envType);
	// A Camp names its tier explicitly.
	if (config.tier !== undefined && !isCampTier(config.tier as string)) {
		throw Object.assign(
			new Error(`camp tier ${JSON.stringify(config.tier)} is not a named tier`),
			{
				code: "CAMP_TIER_UNKNOWN",
				remediation:
					"Use a value from CAMP_TIERS (edge, app, data, untrusted, ops), or omit tier for a Camp that segments on some other axis.",
			},
		);
	}
	const tier = config.tier as CampTier | undefined;

	const require = canonicalizeStringList(
		Array.isArray(config.require) ? config.require : [],
	);
	const prefer = canonicalizeStringList(
		Array.isArray(config.prefer) ? config.prefer : [],
	);
	const labels = canonicalizeLabels(
		(config.labels ?? {}) as Readonly<Record<string, string>>,
	);
	const resolverConfig = parseResolverConfig(
		config.resolverConfig as Partial<PrimitiveResolverConfig> | undefined,
	);
	const resourceMappings = parseResourceMappings(
		Array.isArray(config.resourceMappings) ? config.resourceMappings : [],
	);
	if ("runtime" in config) {
		throw new TypeError(
			"Camp runtime requirements belong in runtimeRequirements",
		);
	}
	const runtimeRequirements = config.runtimeRequirements ?? [];
	if (!Array.isArray(runtimeRequirements)) {
		throw new TypeError("Camp runtimeRequirements must be a list");
	}

	const result: Camp = {
		kind: "camp",
		contract: TOPOLOGY_CONTRACT_VERSION,
		id: env,
		name: env,
		env,
		envType,
		...(tier !== undefined ? { tier } : {}),
		require,
		prefer,
		labels,
		resolverConfig,
		resourceMappings,
		runtimeRequirements: canonicalizeStringList(runtimeRequirements),
	};
	return deepFreeze(result);
}

/**
 * Attach a Camp into a Yard: derive provider from the Yard (never override).
 * Canonical identity becomes `<yardId>/<campId>`.
 */
export function attachCampToYard(
	campObject: Camp,
	options: {
		readonly yardId: string;
		readonly providerId: string;
		readonly resolverConfig?: Partial<PrimitiveResolverConfig>;
		readonly resourceMappings?: readonly ResourceMappingRule[];
	},
): Camp {
	if (campObject?.kind !== "camp") {
		throw new TypeError("attachCampToYard expects a Camp object");
	}
	requireCampEnvironmentType(campObject.envType);
	requireName("yard id", options.yardId);
	requireName("provider id", options.providerId);
	if (
		campObject.derivedProviderId !== undefined &&
		campObject.derivedProviderId !== options.providerId
	) {
		throw Object.assign(
			new Error(
				`Camp provider ${campObject.derivedProviderId} disagrees with Yard provider ${options.providerId}`,
			),
			{ code: CAMP_PROVIDER_SELECTION_FORBIDDEN },
		);
	}
	const mergedResolvers = mergeResolverConfig(
		campObject.resolverConfig,
		parseResolverConfig(options.resolverConfig),
	);
	const mappings =
		options.resourceMappings !== undefined
			? parseResourceMappings(options.resourceMappings)
			: campObject.resourceMappings;

	return deepFreeze({
		...campObject,
		id: `${options.yardId}/${campObject.id}`,
		name: `${options.yardId}/${campObject.id}`,
		derivedProviderId: options.providerId,
		enclosingYardId: options.yardId,
		resolverConfig: mergedResolvers,
		resourceMappings: mappings,
	});
}

export function campToContract(campObject: Camp): CampContract {
	const localId = campObject.id.includes("/")
		? must(campObject.id.split("/").pop(), "campObject.id.split('/').pop()")
		: campObject.id;
	return deepFreeze({
		id: localId,
		env: campObject.env,
		envType: requireCampEnvironmentType(campObject.envType),
		require: campObject.require,
		prefer: campObject.prefer,
		labels: campObject.labels,
		runtimeRequirements: campObject.runtimeRequirements,
	});
}

export function withResolvers(
	campObject: Camp,
	pins: Readonly<Record<string, string>>,
): Camp {
	if (campObject?.kind !== "camp") {
		throw new TypeError("withResolvers expects a Camp object");
	}
	const nextPins: ResolverPin[] = [
		...campObject.resolverConfig.pins,
		...Object.entries(pins).map(([slot, resolverId]) => ({
			slot,
			resolverId,
		})),
	];
	const slots = new Set<string>();
	for (const pin of nextPins) {
		if (slots.has(pin.slot)) {
			throw new Error(`duplicate resolver pin slot: ${pin.slot}`);
		}
		slots.add(pin.slot);
	}
	return deepFreeze({
		...campObject,
		resolverConfig: {
			...campObject.resolverConfig,
			pins: Object.freeze(nextPins),
		},
	});
}

function parseResolverConfig(
	input: Partial<PrimitiveResolverConfig> | undefined,
): PrimitiveResolverConfig {
	if (input === undefined) return EMPTY_RESOLVER_CONFIG;
	const pins = Object.freeze(
		(input.pins ?? []).map((p) => {
			if (!p?.slot || !p?.resolverId) {
				throw new TypeError("resolver pin requires slot and resolverId");
			}
			return Object.freeze({ slot: p.slot, resolverId: p.resolverId });
		}),
	);
	const slots = new Set<string>();
	for (const pin of pins) {
		if (slots.has(pin.slot)) {
			throw new Error(`duplicate resolver pin slot: ${pin.slot}`);
		}
		slots.add(pin.slot);
	}
	return deepFreeze({
		require: canonicalizeStringList(input.require ?? []),
		prefer: canonicalizeStringList(input.prefer ?? []),
		pins,
		properties: canonicalizeProperties(input.properties ?? {}),
		labels: canonicalizeLabels(input.labels ?? {}),
	});
}

function parseResourceMappings(
	rules: readonly ResourceMappingRule[],
): readonly ResourceMappingRule[] {
	return Object.freeze(
		rules.map((rule) => {
			if (!isPlainObject(rule) || !isPlainObject(rule.selector)) {
				throw new TypeError("resource mapping requires selector object");
			}
			if ("provider" in rule || "providerId" in rule) {
				throw Object.assign(
					new Error(
						"ResourceMappingRule must not include provider; Yard fixes provider",
					),
					{ code: CAMP_PROVIDER_SELECTION_FORBIDDEN },
				);
			}
			return Object.freeze({
				selector: Object.freeze({ ...rule.selector }),
				...(rule.definitionId !== undefined
					? { definitionId: rule.definitionId }
					: {}),
				...(rule.resolverId !== undefined
					? { resolverId: rule.resolverId }
					: {}),
				...(rule.className !== undefined ? { className: rule.className } : {}),
				require: canonicalizeStringList(rule.require ?? []),
				prefer: canonicalizeStringList(rule.prefer ?? []),
				properties: canonicalizeProperties(rule.properties ?? {}),
			});
		}),
	);
}

function mergeResolverConfig(
	base: PrimitiveResolverConfig,
	overlay: PrimitiveResolverConfig,
): PrimitiveResolverConfig {
	const pinMap = new Map<string, string>();
	for (const p of base.pins) pinMap.set(p.slot, p.resolverId);
	for (const p of overlay.pins) pinMap.set(p.slot, p.resolverId);
	return deepFreeze({
		require: canonicalizeStringList([...base.require, ...overlay.require]),
		prefer: canonicalizeStringList([...base.prefer, ...overlay.prefer]),
		pins: Object.freeze(
			[...pinMap.entries()].map(([slot, resolverId]) =>
				Object.freeze({ slot, resolverId }),
			),
		),
		properties: canonicalizeProperties({
			...base.properties,
			...overlay.properties,
		}),
		labels: canonicalizeLabels({ ...base.labels, ...overlay.labels }),
	});
}

function toJsonValue(value: unknown): JsonValue {
	if (
		value === null ||
		typeof value === "boolean" ||
		typeof value === "number" ||
		typeof value === "string"
	) {
		return value;
	}
	if (Array.isArray(value)) {
		return Object.freeze(value.map(toJsonValue));
	}
	if (isPlainObject(value)) {
		return canonicalizeProperties(value as Record<string, unknown>);
	}
	throw new TypeError("resolver/resource properties must be JSON-safe");
}

function canonicalizeProperties(
	input: Readonly<Record<string, unknown>>,
): Readonly<Record<string, JsonValue>> {
	const keys = Object.keys(input).sort();
	const out: Record<string, JsonValue> = {};
	for (const key of keys) {
		// `resolverId` is a first-class field on a mapping rule, not a property,
		// so it is dropped rather than refused — a caller that spelled it as a
		// property gets the field it meant, from `rule.resolverId`.
		if (key === "resolverId") continue;
		// Every other key this pattern names is a provider account identifier:
		// `subscriptionId` and `resourceGroup` are Azure, `projectId` is GCP,
		// `accountId` is AWS/Cloudflare. Allowing one into a Camp's properties
		// is exactly the leak this module exists to prevent — a Camp that names
		// an account is no longer placeable on any other provider.
		//
		// The previous shape tested this pattern and then acted only on
		// `provider`/`providerId`, so the four account identifiers were listed
		// as forbidden and silently accepted. `@hobo/bindles` refuses the same
		// key set with the same pattern (`assertAnnotationAllowed`), so the
		// Bindle authoring surface was provider-neutral and the Camp one was not.
		if (
			/^(provider|providerId|subscriptionId|accountId|projectId|resourceGroup)$/i.test(
				key,
			)
		) {
			throw Object.assign(
				new Error(`provider-specific property key forbidden: ${key}`),
				{ code: CAMP_PROVIDER_SELECTION_FORBIDDEN },
			);
		}
		out[key] = toJsonValue(input[key]);
	}
	return Object.freeze(out);
}

function canonicalizeStringList(values: readonly string[]): readonly string[] {
	return Object.freeze(
		[
			...new Set(values.filter((v) => typeof v === "string" && v.length > 0)),
		].sort(),
	);
}

function canonicalizeLabels(
	labels: Readonly<Record<string, string>> | Record<string, string>,
): Readonly<Record<string, string>> {
	const source = labels ?? {};
	const keys = Object.keys(source).sort();
	const out: Record<string, string> = {};
	for (const key of keys) {
		const value = source[key];
		if (typeof value !== "string") {
			throw new TypeError(`label ${key} must be a string`);
		}
		if (/^(provider|providerId|resolverId)$/i.test(key)) {
			throw Object.assign(
				new Error(`provider-specific label forbidden: ${key}`),
				{ code: CAMP_PROVIDER_SELECTION_FORBIDDEN },
			);
		}
		out[key] = value;
	}
	return Object.freeze(out);
}

export function requireCampEnvironmentType(value: unknown): string {
	if (typeof value !== "string" || value.trim().length === 0)
		throw new TypeError(
			"Camp envType must be an explicit, nonblank environment type",
		);
	return value;
}

function requireName(label: string, value: string): void {
	if (typeof value !== "string" || value.length === 0) {
		throw new TypeError(`${label} must be a non-empty string`);
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function deepFreeze<T>(value: T): T {
	if (!value || typeof value !== "object" || Object.isFrozen(value)) {
		return value;
	}
	for (const child of Object.values(value as object)) {
		deepFreeze(child);
	}
	return Object.freeze(value);
}
