import {
	isProviderYard,
	type ProviderYard,
	type StationManifest,
} from "@hobo-labs/platform-sdk/orchestration";
import {
	prebuiltCatalog,
	prebuiltNativeOptions,
} from "@hobo-labs/platform-sdk/providers/prebuilt";
import { isLayer } from "effect/Layer";
import { z } from "zod";
import {
	alchemyYardDeliveries,
	alchemyYardProduct,
} from "./cd-yard-alchemy.js";
import type { YardDelivery } from "./cd-yard-contract.js";
import {
	type NativeYardOptions,
	nativeYardDeliveries,
} from "./cd-yard-native.js";
import { isJsonString } from "./json.js";

const nativeProvider = z
	.strictObject({
		credentialRef: z.custom<NativeYardOptions["credentialRef"]>(
			(value) => isJsonString(value) && value.startsWith("owner://"),
		),
		options: prebuiltNativeOptions.optional(),
		catalog: z
			.custom<typeof prebuiltCatalog>((value) => value instanceof Function)
			.optional(),
		registry: z
			.custom<NativeYardOptions["registry"]>(
				(value) => value instanceof Function,
			)
			.optional(),
		prebuilt: z
			.custom<NonNullable<NativeYardOptions["prebuilt"]>>(
				(value) => value instanceof Function,
			)
			.optional(),
	})
	.refine((entry) => !(entry.registry && (entry.options || entry.catalog)));
type NativeProvider = z.infer<typeof nativeProvider>;

type AlchemyOptions = Parameters<typeof alchemyYardDeliveries>[0];
const alchemyProvider = z.strictObject({
	state: z.custom<AlchemyOptions["state"]>(isLayer),
	products: z.array(alchemyYardProduct).readonly().optional(),
});

export const yardProviderDiscovery = z
	.array(
		z
			.strictObject({
				yard: z.custom<ProviderYard>(isProviderYard),
				native: nativeProvider.optional(),
				alchemy: alchemyProvider.optional(),
			})
			.refine((entry) => entry.native || entry.alchemy),
	)
	.min(1)
	.readonly();

export type YardProviderDiscovery = z.infer<typeof yardProviderDiscovery>;

const mapper = z.object({
	build: z.custom((value) => value instanceof Function),
	bindsEntrypoint: z.boolean(),
	annotations: z.array(z.string()),
	operations: z.array(z.string()),
	resourceTypes: z.array(z.string()),
});

const alchemyYard = z.custom<AlchemyOptions["yard"]>(
	(yard) =>
		isProviderYard(yard) &&
		Object.values(yard.mappings).every(
			(item) => mapper.safeParse(item).success,
		),
);

function nativeDeliveries(yard: ProviderYard, native: NativeProvider) {
	const registry =
		native.registry ??
		(native.catalog ?? prebuiltCatalog)(yard, native.options);
	const options = { registry, credentialRef: native.credentialRef };
	return nativeYardDeliveries(
		yard,
		native.prebuilt ? { ...options, prebuilt: native.prebuilt } : options,
	);
}

function alchemyDeliveries(
	yard: ProviderYard,
	alchemy: z.infer<typeof alchemyProvider>,
) {
	const products = alchemy.products ?? [];
	for (const product of products) {
		const binding = yard.bindings.find(
			(row) => row.productId === product.productId,
		);
		if (!binding) throw new Error("No compatible Alchemy product binding.");
		for (const key of [
			"kind",
			"primitive",
			"port",
			"physicalIdAttribute",
		] as const) {
			if (
				Object.hasOwn(binding.properties, key) &&
				binding.properties[key] !== product[key]
			)
				throw new Error(
					"Alchemy configuration conflicts with its registered binding.",
				);
		}
	}
	const available = alchemyYardDeliveries({
		yard: alchemyYard.parse(yard),
		state: alchemy.state,
		products,
	});
	const ids = products.map((p) => p.productId);
	if (
		new Set(ids).size !== ids.length ||
		ids.some((id) => !available.some((delivery) => delivery.productId === id))
	)
		throw new Error(
			"Alchemy products must identify unique, compatible prebuilt bindings.",
		);

	return available;
}

export function discoverYardDeliveries(
	station: StationManifest,
	providers: YardProviderDiscovery,
): readonly YardDelivery[] {
	const entries = yardProviderDiscovery.parse(providers);
	const seen = new Set<ProviderYard>();
	for (const { yard } of entries) {
		if (!station.yards.includes(yard) || seen.has(yard))
			throw new Error(
				"Discovery requires unique Yards registered at this Station.",
			);
		seen.add(yard);
	}
	const deliveries: YardDelivery[] = [];
	for (const { yard, native, alchemy } of entries) {
		const matches: YardDelivery[] = [];
		if (native) matches.push(...nativeDeliveries(yard, native));
		if (alchemy) matches.push(...alchemyDeliveries(yard, alchemy));
		if (
			!matches.length ||
			new Set(matches.map((d) => d.productId)).size !== matches.length
		)
			throw new Error(
				"The Yard needs an unambiguous, readable prebuilt provider.",
			);
		deliveries.push(...matches);
	}
	return Object.freeze(deliveries);
}
