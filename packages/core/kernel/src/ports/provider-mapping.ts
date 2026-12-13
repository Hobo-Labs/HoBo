import { parseJsonObject } from "../json.js";
import { MANIFEST_PATHS } from "./capability-manifest.js";
import type {
	CloudProvider,
	CostSignal,
	Match,
	PortRequest,
	PublishedManifestDocuments,
	ResourcePlan,
} from "./cloud-provider.js";

type FeatureSet = {
	readonly port: string;
	readonly features: readonly string[];
};

type Mapping = FeatureSet & {
	readonly resourceClass: string;
	readonly providerService: string;
};

export function matchPortFeatures(
	mapping: FeatureSet,
	request: PortRequest,
): Match {
	if (request.port !== mapping.port) return { kind: "none" };
	const missing = (request.features ?? []).filter(
		(feature) => !mapping.features.includes(feature),
	);
	return missing.length === 0 ? { kind: "full" } : { kind: "partial", missing };
}

export function bindProviderCapabilities<Key extends string, Cost>(
	classes: Readonly<Record<Key, Mapping>>,
	keys: readonly Key[],
	estimateCost: (key: Key) => Cost,
) {
	const byPort = new Map<string, Mapping>();
	const capabilities = keys.map((key) => {
		const mapping = classes[key];
		if (byPort.has(mapping.port)) {
			throw new Error(`Duplicate provider port ${mapping.port}`);
		}
		byPort.set(mapping.port, mapping);
		return {
			port: mapping.port,
			satisfies(request: PortRequest) {
				return matchPortFeatures(mapping, request);
			},
			estimateCost(_request: PortRequest) {
				return estimateCost(key);
			},
		};
	});
	return {
		capabilities,
		mappingFor(port: string) {
			return byPort.get(port);
		},
	};
}

export function createPublishedProvider<Key extends string, Result>(input: {
	readonly id: string;
	readonly name: string;
	readonly regions: readonly string[];
	readonly published: PublishedManifestDocuments;
	readonly classes: Readonly<Record<Key, Mapping>>;
	readonly keys: readonly Key[];
	readonly estimateCost: (key: Key) => CostSignal;
	readonly realize: (plan: ResourcePlan) => Result;
}): Omit<CloudProvider, "realize"> & { realize(plan: ResourcePlan): Result } {
	const { id, name, published, realize } = input;
	const { capabilities, mappingFor } = bindProviderCapabilities(
		input.classes,
		input.keys,
		input.estimateCost,
	);
	return {
		id,
		regions: [...input.regions],
		capabilities,
		realize(plan) {
			return realize(plan);
		},
		capabilityManifest() {
			return {
				providerId: id,
				published,
				capabilities: parseJsonObject(
					published[MANIFEST_PATHS.capabilities] ?? "{}",
				),
				auth: parseJsonObject(published[MANIFEST_PATHS.auth] ?? "{}"),
				cost: parseJsonObject(published[MANIFEST_PATHS.cost] ?? "{}"),
			};
		},
		client(port, outputs) {
			const mapping = mappingFor(port);
			if (!mapping) {
				throw new Error(`${name} provider has no client for port ${port}`);
			}
			return {
				port,
				resourceClass: mapping.resourceClass,
				providerService: mapping.providerService,
				bindings: outputs,
			};
		},
	};
}

type MonthlyRate = {
	readonly sku: string;
	readonly unit: string;
	readonly marginalPrice: string;
	readonly included: number;
};

export function monthlyRate(fact: MonthlyRate) {
	return {
		sku: fact.sku,
		unit: fact.unit,
		marginalPrice: fact.marginalPrice,
		freeTier: { unit: fact.unit, included: fact.included, reset: "monthly" },
	};
}

export function estimateNonzeroMonthlyRate(fact: MonthlyRate): CostSignal {
	const { sku, unit, marginalPrice, freeTier } = monthlyRate(fact);
	return {
		currency: "USD",
		sku,
		unit,
		marginalPrice,
		pricingStatus: /^0(?:\.0+)?$/u.test(marginalPrice) ? "unknown" : "estimate",
		freeTier,
	};
}
