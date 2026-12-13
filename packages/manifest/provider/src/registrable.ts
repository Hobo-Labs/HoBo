import type { CapabilityManifest } from "@hobo/core";
import { featureMatcher } from "@hobo/core/provider-mapping";
import type { ParsedProviderManifest } from "./parse.js";
import { activeMappings, toCapabilityManifest } from "./publish.js";

export type ManifestCapability = {
	readonly port: string;
	readonly mappingId: string;
	satisfies(req: { port: string; features?: string[] }): {
		kind: string;
		missing?: string[];
	};
	estimateCost(req: { port: string }): {
		marginalPrice: string;
		sku: string;
		unit: string;
		pricingStatus?: "unknown" | "estimate" | "verified-zero";
	};
};

export type ManifestProvider = {
	readonly id: string;
	readonly regions: string[];
	readonly capabilities: ManifestCapability[];
	readonly shadowedMappings: readonly string[];
	capabilityManifest(): CapabilityManifest;
};

type CostFact = {
	readonly port?: string;
	readonly sku?: string;
	readonly unit?: string;
	readonly marginalPrice?: string;
	readonly pricingStatus?: "unknown" | "estimate";
};

export function providerFromManifest(
	manifest: ParsedProviderManifest,
): ManifestProvider {
	const published = toCapabilityManifest(manifest);
	const facts = published.cost.facts as readonly CostFact[];
	const { active, shadowedMappings, regions } = activeMappings(manifest);
	const capabilities: ManifestCapability[] = [];
	for (const mapping of active.values()) {
		const fact = facts.find((candidate) => candidate.port === mapping.port);
		capabilities.push({
			port: mapping.port,
			mappingId: mapping.id,
			satisfies: featureMatcher(mapping),
			estimateCost() {
				return {
					marginalPrice: fact?.marginalPrice ?? "0",
					sku: fact?.sku ?? `${published.providerId}:${mapping.port}`,
					unit: fact?.unit ?? "",
					pricingStatus: fact?.pricingStatus ?? "unknown",
				};
			},
		});
	}

	return {
		id: published.providerId,
		regions,
		capabilities,
		shadowedMappings,
		capabilityManifest: () => published,
	};
}
