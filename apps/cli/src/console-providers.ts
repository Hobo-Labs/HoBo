import { createCloudflareProvider } from "@hobo/cloud-cloudflare";
import {
	collectStream,
	createEventBackedRegistry,
	createRegistryFromProviders,
	foldRegistryStream,
} from "@hobo/control-plane";
import type { openCapabilityReviews } from "@hobo/control-plane/capability-review";
import type { EventStore } from "@hobo/core";
import { REGISTRY_STREAM } from "./add-command.js";
import { APPLICATION_PORT, APPLICATION_PROVIDER } from "./cd-application.js";
import { GITOPS_PROVIDER } from "./cd-gitops-camps.js";
import { portPlannerProviders } from "./cd-planner-offerings.js";
import { defaultProviders, toRegistrableProvider } from "./platform/compose.js";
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
	const planned = createEventBackedRegistry({
		store: deployments,
		streamId: REGISTRY_STREAM,
		builtIn: defaultProviders().map(({ id }) => id),
		base: createRegistryFromProviders([
			toRegistrableProvider(createCloudflareProvider()),
		]),
	});
	const delivered = createRegistryFromProviders(
		portPlannerProviders(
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
	);
	const providers = () => [
		...new Set([...planned.providers(), ...delivered.providers()]),
	];
	return {
		...planned,
		get catalogHash() {
			return planned.catalogHash;
		},
		providers,
		definitions() {
			const own = new Set(planned.providers());
			return [
				...planned.definitions(),
				...delivered
					.definitions()
					.filter(({ providerId }) => !own.has(providerId)),
			];
		},
	};
}

export const consoleReviewProviders = (
	deployments: Pick<EventStore, "read">,
): Pick<
	Parameters<typeof openCapabilityReviews>[0],
	"builtIn" | "installed"
> => ({
	builtIn: defaultProviders().map(({ id }) => id),
	installed: async () =>
		foldRegistryStream(await collectStream(deployments, REGISTRY_STREAM))
			.serving,
});
