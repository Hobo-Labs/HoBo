import { createCloudflareProvider } from "@hobo/cloud-cloudflare";
import {
	createEventBackedRegistry,
	createRegistryFromProviders,
} from "@hobo/control-plane";
import type { EventStore } from "@hobo/core";
import { REGISTRY_STREAM } from "./add-command.js";
import { APPLICATION_PORT, APPLICATION_PROVIDER } from "./cd-application.js";
import { GITOPS_PROVIDER } from "./cd-gitops-camps.js";
import { portPlannerProviders } from "./cd-planner-offerings.js";
import { toRegistrableProvider } from "./compose.js";
import {
	CATALOG_REALIZED_PRODUCTS,
	PROVIDER_DELIVERY_COVERAGE,
} from "./provider-hosting-catalog.js";

const DELIVERY_PORTS = {
	...Object.fromEntries(
		PROVIDER_DELIVERY_COVERAGE.filter(
			({ realization }) => realization !== "refused",
		).map(({ providerId }) => [providerId, "deployment"]),
	),
	...CATALOG_REALIZED_PRODUCTS,
	[APPLICATION_PROVIDER]: APPLICATION_PORT,
	[GITOPS_PROVIDER]: APPLICATION_PORT,
};

export function openConsoleProviders(deployments: Pick<EventStore, "read">) {
	return createEventBackedRegistry({
		store: deployments,
		streamId: REGISTRY_STREAM,
		base: createRegistryFromProviders([
			toRegistrableProvider(createCloudflareProvider()),
			...portPlannerProviders(
				Object.entries(DELIVERY_PORTS).map(([id, port]) => ({
					id,
					port,
					regions: [],
				})),
				({ id, port }) => ({
					id,
					port,
					unit: "publication",
					realizedBy: "HoBo CD",
				}),
			),
		]),
	});
}
