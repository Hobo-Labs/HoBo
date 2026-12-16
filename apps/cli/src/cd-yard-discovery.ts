import {
	isProviderYard,
	type ProviderYard,
	providerKey,
	type StationManifest,
} from "@hobo-labs/platform-sdk/orchestration";
import { azureResolverRegistry } from "@hobo-labs/platform-sdk/providers/azure";
import { gcpResolverRegistry } from "@hobo-labs/platform-sdk/providers/gcp";
import { kubernetesResolverRegistry } from "@hobo-labs/platform-sdk/providers/kubernetes";
import { isLayer } from "effect/Layer";
import { z } from "zod";
import {
	alchemyYardDeliveries,
	alchemyYardProduct,
} from "./cd-yard-alchemy.js";
import type { YardDelivery } from "./cd-yard-contract.js";
import { nativeWorkload } from "./cd-yard-destination.js";
import {
	type NativeYardOptions,
	nativeYardDeliveries,
} from "./cd-yard-native.js";
import { isJsonString } from "./json.js";

const kubernetes = z.object({
	apiServerUrl: z.url({ protocol: /^https$/u }).refine((value) => {
		if (!URL.canParse(value)) return false;
		const url = new URL(value);
		return url.href === `${url.origin}/`;
	}),
});
const gcp = z.object({ projectId: z.string().min(1) });
const azure = z.object({
	subscriptionId: z.string().min(1),
	resourceGroup: z.string().min(1),
});

const nativeProvider = z
	.strictObject({
		credentialRef: z.custom<NativeYardOptions["credentialRef"]>(
			(value) => isJsonString(value) && value.startsWith("owner://"),
		),
		options: z
			.union([kubernetes.strict(), gcp.strict(), azure.strict()])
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
	.refine((entry) => !(entry.registry && entry.options));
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

function providerScope<Fields extends Record<string, z.ZodType>>(
	yard: ProviderYard,
	schema: z.ZodObject<Fields>,
	options: NativeProvider["options"],
) {
	if (!options) return schema.parse(yard.properties);
	for (const [key, value] of Object.entries(options)) {
		if (Object.hasOwn(yard.properties, key) && yard.properties[key] !== value)
			throw new Error(
				"Native provider configuration conflicts with its registered Yard.",
			);
	}
	return schema.strict().parse(options);
}

function registryFor(
	yard: ProviderYard,
	native: NativeProvider,
): NativeYardOptions["registry"] {
	if (native.registry) return native.registry;
	switch (providerKey(yard.providerId)) {
		case "kubernetes": {
			const scope = providerScope(yard, kubernetes, native.options);
			return (resolveCredential) =>
				kubernetesResolverRegistry({ ...scope, resolveCredential });
		}
		case "gcp": {
			const scope = providerScope(yard, gcp, native.options);
			return (resolveCredential) =>
				gcpResolverRegistry({ ...scope, resolveCredential });
		}
		case "azure": {
			const scope = providerScope(yard, azure, native.options);
			return (resolveCredential) =>
				azureResolverRegistry({ ...scope, resolveCredential });
		}
		default:
			throw new Error("Supply the SDK resolver registry for this native Yard.");
	}
}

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
	const registry = registryFor(yard, native);
	const options = { registry, credentialRef: native.credentialRef };
	const available = nativeYardDeliveries(
		yard,
		native.prebuilt ? { ...options, prebuilt: native.prebuilt } : options,
	);
	return native.registry
		? available
		: available.filter((delivery) => nativeWorkload(delivery.productId));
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
