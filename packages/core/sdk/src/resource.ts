import type {
	CapabilityVerdict,
	ResourceDefinition,
} from "@hobo/control-plane";
import {
	isUnavailablePricingUnit,
	type JsonValue,
	MAX_PRICING_UNIT_LENGTH,
} from "@hobo/core";

import {
	deepFreeze,
	isString,
	requireNonEmptyString,
	requireRecord,
	SdkDeclarationError,
} from "./errors.js";
import { RESOURCE_DEFINITION_SCHEMA } from "./schema.js";

// `defineResource` is an authoring factory over @hobo/cloud's EXISTING
// `ResourceDefinition` (packages/cloud/src/registry/catalog.ts) — the exact
// record the Registry projection catalogs and Matching ranks. The SDK adds the
// walkthrough's authoring surface (type/engine/class/with/match) and lowers it
// onto that target type; it invents no second definition shape.

export interface ResourceRealization {
	providerId?: string;
	definitionId?: string;
	regions?: string[];
	cost?: {
		sku: string;
		unit: string;
		marginalPrice: string;
		pricingStatus?: "unknown" | "estimate" | "verified-zero";
	};
	/** Provider-specific realization properties (ha: true, consistency: …). */
	properties?: Record<string, JsonValue>;
}

export interface DefineResourceSpec {
	/** Abstract capability port ("database", "kv", "bucket"). */
	type: string;
	engine?: string;
	class?: string;
	/** The provider realization this definition pins — a provider package value. */
	with: ResourceRealization;
	/** Specificity selectors; a definition wins over `{}` defaults by match keys. */
	match?: Record<string, string>;
	features?: string[];
	regions?: string[];
	priority?: number;
}

export interface SdkResourceDefinition extends ResourceDefinition {
	readonly schema: string;
	readonly match: Readonly<Record<string, string>>;
	readonly properties: Readonly<Record<string, JsonValue>>;
}

function resourcePricingStatus(cost: NonNullable<ResourceRealization["cost"]>) {
	if (isString(cost.unit) && cost.unit.length > MAX_PRICING_UNIT_LENGTH)
		throw new SdkDeclarationError(
			"defineResource",
			"with.cost.unit",
			"expected at most 128 UTF-16 code units",
		);
	if (isString(cost.marginalPrice) && cost.marginalPrice.length > 128)
		throw new SdkDeclarationError(
			"defineResource",
			"with.cost.marginalPrice",
			"expected a nonnegative canonical decimal of at most 128 characters",
		);
	if (
		cost.pricingStatus !== undefined &&
		cost.pricingStatus !== "unknown" &&
		cost.pricingStatus !== "estimate" &&
		cost.pricingStatus !== "verified-zero"
	)
		throw new SdkDeclarationError(
			"defineResource",
			"with.cost.pricingStatus",
			"unsupported pricing status",
		);
	if (
		!isString(cost.sku) ||
		cost.sku.trim() === "" ||
		!isString(cost.marginalPrice) ||
		cost.marginalPrice.trim() === "" ||
		!isString(cost.unit) ||
		isUnavailablePricingUnit(cost.unit) ||
		cost.pricingStatus === "unknown"
	)
		return "unknown" as const;
	if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/u.test(cost.marginalPrice))
		throw new SdkDeclarationError(
			"defineResource",
			"with.cost.marginalPrice",
			"expected a nonnegative canonical decimal of at most 128 characters",
		);
	const zero = !/[1-9]/u.test(cost.marginalPrice);
	if (cost.pricingStatus === "verified-zero") {
		if (!zero)
			throw new SdkDeclarationError(
				"defineResource",
				"with.cost.pricingStatus",
				"verified-zero requires a zero marginal price",
			);
		return "verified-zero" as const;
	}
	return zero ? ("unknown" as const) : ("estimate" as const);
}

function providerIdOf(realization: ResourceRealization): string {
	if (realization.providerId !== undefined && realization.providerId !== "") {
		return realization.providerId;
	}
	const definitionId = realization.definitionId;
	if (definitionId?.includes(".")) {
		const prefix = definitionId.split(".")[0];
		if (prefix !== undefined && prefix !== "") return prefix;
	}
	throw new SdkDeclarationError(
		"defineResource",
		"with.providerId",
		"provider realization must carry providerId or a dotted definitionId",
	);
}

export function defineResource(
	spec: DefineResourceSpec,
): SdkResourceDefinition {
	const record = requireRecord("defineResource", "spec", spec);
	const port = requireNonEmptyString("defineResource", "type", record.type);
	const realization = requireRecord(
		"defineResource",
		"with",
		record.with,
	) as ResourceRealization;
	const providerId = providerIdOf(realization);

	const match = requireRecord("defineResource", "match", record.match ?? {});
	for (const [key, value] of Object.entries(match)) {
		requireNonEmptyString("defineResource", `match.${key}`, value);
	}

	const features = [
		...(spec.engine !== undefined
			? [requireNonEmptyString("defineResource", "engine", spec.engine)]
			: []),
		...(spec.class !== undefined
			? [requireNonEmptyString("defineResource", "class", spec.class)]
			: []),
		...(spec.features ?? []).map((feature, index) =>
			requireNonEmptyString("defineResource", `features[${index}]`, feature),
		),
	];
	const regions = (spec.regions ?? realization.regions ?? []).map(
		(region, index) =>
			requireNonEmptyString("defineResource", `regions[${index}]`, region),
	);
	const id =
		realization.definitionId ??
		[providerId, port, ...(spec.class !== undefined ? [spec.class] : [])].join(
			".",
		);
	// An authored definition outscores the provider's `{}` default by carrying
	// every match selector and feature as specificity.
	const specificity = Object.keys(match).length + features.length;
	const suppliedCost = realization.cost;
	const pricingStatus = suppliedCost
		? resourcePricingStatus(suppliedCost)
		: "unknown";
	const unknownSku = suppliedCost ? suppliedCost.sku : id;
	const unknownUnit = suppliedCost?.unit;
	const cost =
		!suppliedCost || pricingStatus === "unknown"
			? {
					sku: isString(unknownSku) ? unknownSku : "",
					unit:
						isString(unknownUnit) && !isUnavailablePricingUnit(unknownUnit)
							? unknownUnit
							: "unknown",
					marginalPrice: "",
					pricingStatus: "unknown" as const,
				}
			: { ...suppliedCost, pricingStatus };

	const featureSet = new Set(features);

	return deepFreeze({
		schema: RESOURCE_DEFINITION_SCHEMA,
		id,
		providerId,
		port,
		features,
		regions,
		specificity,
		priority: spec.priority ?? 0,
		cost,
		match: { ...(match as Record<string, string>) },
		properties: { ...realization.properties },
		satisfies(req: { port: string; features?: string[] }): CapabilityVerdict {
			if (req.port !== port) return { kind: "none" };
			const missing = (req.features ?? []).filter(
				(feature) => !featureSet.has(feature),
			);
			return missing.length === 0
				? { kind: "full" }
				: { kind: "partial", missing };
		},
	});
}
