import type { CampTopology } from "@hobo/cd-core";
import type { RegistrableProvider } from "@hobo/control-plane";

export type PortOffer = Readonly<{
	id: string;
	port: string;
	unit: string;
	realizedBy: string;
	pinsProduct?: boolean;
}>;

export function portPlannerProviders<
	Camp extends Pick<CampTopology, "regions">,
>(
	camps: readonly Camp[],
	offerOf: (camp: Camp) => PortOffer | undefined,
): RegistrableProvider[] {
	const offers = new Map<string, PortOffer & { regions: Set<string> }>();
	for (const camp of camps) {
		const offer = offerOf(camp);
		if (!offer) continue;
		const { regions } = offers.get(offer.id) ?? { regions: new Set<string>() };
		for (const region of camp.regions) regions.add(region);
		offers.set(offer.id, { ...offer, regions });
	}
	return [...offers.values()]
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
		.map(
			({ id, port, unit, realizedBy, pinsProduct, regions }) =>
				({
					id,
					regions: [...regions].sort(),
					capabilities: [
						{
							port,
							satisfies(request) {
								if (request.port !== port) return { kind: "none" };
								return (request.features ?? []).length === 0
									? { kind: "full" }
									: { kind: "partial", missing: [...(request.features ?? [])] };
							},
							estimateCost() {
								return {
									marginalPrice: "0",
									sku: port,
									unit,
									pricingStatus: "unknown",
								};
							},
						},
					],
					capabilityManifest() {
						return {
							providerId: id,
							published: {},
							capabilities: {
								capabilities: [
									{
										port,
										features: [],
										...(pinsProduct
											? { productId: port }
											: { productIds: [port] }),
										realizedBy,
									},
								],
							},
							cost: { facts: [] },
						};
					},
				}) satisfies RegistrableProvider,
		);
}
