import { isDeepStrictEqual } from "node:util";
import {
	CONNECTIVITY_TIER_LEVELS,
	type ConnectivityTierName,
	deriveConnectivityPlan,
	type JunctionDefinition,
	junction,
} from "@hobo/junctions";
import { yardBindingRowKey } from "@hobo/manifest-bindings";
import {
	defineStation,
	isProviderYard,
	type ProviderYard,
	type StationManifest,
} from "@hobo-labs/platform-sdk/orchestration";
import { z } from "zod";
import { applicationKind } from "./cd-application.js";
import type { YardDelivery } from "./cd-yard-contract.js";
import {
	discoverYardDeliveries,
	yardProviderDiscovery,
} from "./cd-yard-discovery.js";
import { type YardMigration, yardMigrations } from "./cd-yard-migration.js";
import {
	type YardSelectionPolicy,
	yardSelectionPolicy,
} from "./cd-yard-selection.js";
import { type YardTraffic, yardTrafficSchema } from "./cd-yard-traffic.js";
import { isJsonArray, isJsonObject, isJsonString } from "./json.js";

export type YardRoute = Readonly<{
	yard: ProviderYard;
	junction: string;
	members: readonly ProviderYard[];
	selection?: YardSelectionPolicy | undefined;
	traffic?: YardTraffic | undefined;
	migrations?: readonly YardMigration[] | undefined;
	deliveries: readonly YardDelivery[];
}>;

const isolation = z.object({
	tenant: z.string().min(1),
	residency: z.string(),
	airgap: z.boolean(),
	trustDomain: z.string(),
});
const memberManifest = z.object({
	yardName: z.string(),
	region: z.string().nullable(),
	capabilities: z.array(
		z.custom<ConnectivityTierName>(
			(value) =>
				isJsonString(value) && Object.hasOwn(CONNECTIVITY_TIER_LEVELS, value),
		),
	),
	residency: z.array(z.string()),
});

function isRegistration<T>(input: T) {
	if (
		!isJsonObject(input) ||
		!isJsonString(input.name) ||
		!isJsonArray(input.yards) ||
		!input.yards.every(isProviderYard)
	)
		return false;
	return isDeepStrictEqual(
		input,
		defineStation(input.name, {
			yards: input.yards,
			isolation: isolation.parse(input.isolation),
		}),
	);
}

function isJunction<T>(input: T) {
	if (
		!isJsonObject(input) ||
		!isJsonString(input.name) ||
		!isJsonArray(input.yards) ||
		!input.yards.every(isProviderYard) ||
		!isJsonArray(input.members)
	)
		return false;
	const manifests = Object.fromEntries(
		input.members.map((member) => {
			const { yardName, region, ...manifest } = memberManifest.parse(member);
			return [yardName, region === null ? manifest : { ...manifest, region }];
		}),
	);
	return isDeepStrictEqual(
		input,
		junction(input.name, { yards: input.yards, manifests }),
	);
}

const registration = z.object({
	station: z.custom<StationManifest>(isRegistration),
	junctions: z.array(z.custom<JunctionDefinition>(isJunction)).min(1),
	providers: yardProviderDiscovery.optional(),
	traffic: z.array(yardTrafficSchema).optional(),
	selection: z
		.array(
			z.strictObject({
				yard: z.custom<ProviderYard>(isProviderYard),
				policy: yardSelectionPolicy,
			}),
		)
		.optional(),
	migrations: yardMigrations.optional(),
	deliveries: z
		.array(
			z
				.object({
					mode: z.literal("prebuilt"),
					bindingKey: z.string().min(1).optional(),
					projectionDigest: z
						.custom<NonNullable<YardDelivery["projectionDigest"]>>(
							(value) => value instanceof Function,
						)
						.optional(),
					yard: z.custom<ProviderYard>(isProviderYard),
					productId: z.string().min(1),
					kinds: z.array(applicationKind).min(1).readonly(),
					prepare: z.custom<YardDelivery["prepare"]>(
						(value) => value instanceof Function,
					),
				})
				.readonly(),
		)
		.optional(),
});

export function parseYardRoutes<T>(input: T) {
	const {
		station,
		junctions,
		deliveries: explicit,
		providers,
		traffic,
		selection,
		migrations,
	} = registration.parse(input);
	const deliveries = [
		...(explicit ?? []),
		...(providers ? discoverYardDeliveries(station, providers) : []),
	];
	if (!deliveries.length)
		throw new TypeError(
			"A Station needs at least one compatible prebuilt delivery.",
		);
	for (const policies of [traffic ?? [], selection ?? []]) {
		const seen = new Set<ProviderYard>();
		for (const entry of policies) {
			if (
				seen.has(entry.yard) ||
				!deliveries.some((d) => d.yard === entry.yard)
			)
				throw new TypeError("Duplicate or unreachable Yard policy.");
			seen.add(entry.yard);
		}
	}
	const byYard = new Map<string, YardRoute>();
	const names = new Set<string>();
	const connections = new Map<ProviderYard, JunctionDefinition | null>();
	for (const link of junctions) {
		if (
			names.has(link.name) ||
			deriveConnectivityPlan(link).residencyConflicts.length
		)
			throw new TypeError("Duplicate or incompatible Junction");
		names.add(link.name);
		for (const yard of link.yards) {
			if (!station.yards.includes(yard))
				throw new TypeError("Unregistered Junction member");
			connections.set(yard, connections.has(yard) ? null : link);
		}
	}
	for (const delivery of deliveries) {
		const { yard, productId } = delivery;
		const link = connections.get(yard);
		const previous = byYard.get(yard.name)?.deliveries ?? [];
		if (
			!link ||
			!yard.camps.length ||
			yard.bindings.filter(
				(binding) =>
					binding.productId === productId &&
					(delivery.bindingKey === undefined ||
						delivery.bindingKey === yardBindingRowKey(binding)),
			).length !== 1 ||
			previous.some((existing) => existing.productId === productId)
		)
			throw new TypeError("Unreachable or ambiguous Yard delivery");
		byYard.set(
			yard.name,
			Object.freeze({
				yard,
				junction: link.name,
				members: link.yards,
				selection: selection?.find((p) => p.yard === yard)?.policy,
				traffic: traffic?.find((p) => p.yard === yard),
				migrations,
				deliveries: Object.freeze([...previous, delivery]),
			}),
		);
	}
	return { station, byYard };
}
