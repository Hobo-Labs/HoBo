import { cloneAsJson } from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import {
	buildDeploymentRequestFromParts,
	contentHashOf,
	createLocalHostCatalog,
	createYardRuntimeCatalog,
	foldYardEventStoreAll,
	inventorySnapshotFromFold,
	LOCAL_HOST_PROVIDER_ID,
	localYardInstance,
	parseBindleDeploymentRequest,
	resolveBindleDeployment,
	YARD_EVENTS,
	type YardFirstPlacementDeps,
	yardEvent,
} from "../../src/index.js";
import { approveLocalHosting } from "../../test/helpers/local-hosting.js";
import { placementYard } from "../../test/support/placement-yard.js";
import pact from "../pacts/broker_yard_placement.pact.json" with {
	type: "json",
};

type RecordedBody = (typeof pact.interactions)[number]["request"]["body"];

interface ProviderState {
	readonly requested: Parameters<typeof placementYard>;
	readonly deps: Partial<YardFirstPlacementDeps>;
}

const LOCAL_YARD_ID = "yard:local-main";
const localYard = localYardInstance({
	yardId: LOCAL_YARD_ID,
	ownerTenantId: "local",
	providerId: LOCAL_HOST_PROVIDER_ID,
});

function azureRuntimeCatalog() {
	const runtimeCatalog = createYardRuntimeCatalog();
	runtimeCatalog.register({
		schemaVersion: "hobo.yard-runtime/v1",
		runtimeId: "azure-yard/v1",
		providerId: "azure",
		version: "1",
		supportedLayout: {
			regions: [],
			capabilities: [],
			requireProperties: [],
		},
		resolverCatalogHash: contentHashOf("r"),
		generatorConnectorId: "conn",
		default: true,
		priority: 1,
		requiredPermissions: [],
		conformanceRef: "c",
		conformanceHash: contentHashOf("c"),
		status: "approved",
	});
	return runtimeCatalog;
}

const PROVIDER_STATES = new Map<string | undefined, ProviderState>([
	[
		"the local yard is registered and ready",
		{
			requested: [LOCAL_YARD_ID, LOCAL_HOST_PROVIDER_ID],
			deps: {
				authorizeLocalHosting: approveLocalHosting,
				priorEvents: [
					yardEvent(YARD_EVENTS.Registered, { yard: localYard }),
					yardEvent(YARD_EVENTS.Ready, { yardId: LOCAL_YARD_ID }),
				],
			},
		},
	],
	[
		"only an azure yard runtime is registered",
		{
			requested: ["yard:azure-main", "azure"],
			deps: { runtimeCatalog: azureRuntimeCatalog() },
		},
	],
]);

async function resolve(state: string | undefined, body: RecordedBody) {
	const prepared = PROVIDER_STATES.get(state);
	if (!prepared) throw new Error(`unknown provider state: ${state}`);
	const complete = buildDeploymentRequestFromParts({
		bindleName: "shop",
		yard: placementYard(...prepared.requested),
		resources: [{ resourceId: "api", port: "hobo:http-service", features: [] }],
	});
	const result = await resolveBindleDeployment(
		parseBindleDeploymentRequest(
			cloneAsJson({
				...complete,
				...body,
				yard: { ...complete.yard, ...body.yard },
			}),
		),
		{
			brokerId: "broker:pact",
			catalog: createLocalHostCatalog(),
			seedLocalYard: false,
			...prepared.deps,
		},
	);
	expect(result.events.map(({ type }) => type)).toContain(
		result.outcome === "resolved"
			? YARD_EVENTS.PlacementResolved
			: YARD_EVENTS.PlacementRejected,
	);
	return result;
}

function fold({ events = [] }: RecordedBody) {
	return inventorySnapshotFromFold(
		foldYardEventStoreAll(
			"broker:pact",
			events.map(({ type }) => ({
				...yardEvent(YARD_EVENTS.Registered, {
					yard: localYard,
					yardId: LOCAL_YARD_ID,
				}),
				type,
			})),
		),
	);
}

async function answer({
	providerState,
	request,
}: (typeof pact.interactions)[number]): Promise<object> {
	try {
		return request.path.endsWith("/fold")
			? fold(request.body)
			: await resolve(providerState, request.body);
	} catch (error) {
		if (error instanceof Error) return error;
		throw error;
	}
}

describe("BrokerYardPlacement provider verification", () => {
	it.each(pact.interactions)("$description", async (interaction) => {
		expect(await answer(interaction)).toMatchObject(interaction.response.body);
	});
});
