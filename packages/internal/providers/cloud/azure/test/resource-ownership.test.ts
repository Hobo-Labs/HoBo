import { guardMutations, parseResolveRequest } from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import {
	describeResourceOwnership,
	type OwnershipIdentity,
} from "@hobo/testing-conformance/cloud";
import { describe, expect, it } from "vitest";
import {
	AZURE_BLOB_STORAGE_PRODUCT_ID,
	AZURE_CONTAINER_APPS_PRODUCT_ID,
	AZURE_COSMOS_DB_PRODUCT_ID,
	AZURE_COSMOS_TABLE_PRODUCT_ID,
	AZURE_KEY_VAULT_PRODUCT_ID,
	AZURE_REDIS_CACHE_PRODUCT_ID,
	AZURE_SERVICE_BUS_QUEUE_PRODUCT_ID,
	AZURE_SERVICE_BUS_TOPIC_PRODUCT_ID,
	AZURE_STORAGE_QUEUE_PRODUCT_ID,
	azureResolverRegistry,
} from "../src/index.js";
import { createFakeArm, type FakeArm } from "./support/fake-arm.js";

const SUBSCRIPTION = "3fa85f64-5717-4562-b3fc-2c963f66afa6";
const PROVIDERS = `/subscriptions/${SUBSCRIPTION}/resourceGroups/shared/providers`;
const STORAGE = `${PROVIDERS}/Microsoft.Storage/storageAccounts/account`;
const BUS = `${PROVIDERS}/Microsoft.ServiceBus/namespaces/bus`;
const TABLES = `${PROVIDERS}/Microsoft.DocumentDB/databaseAccounts/tables`;
const ENVIRONMENT = `${PROVIDERS}/Microsoft.App/managedEnvironments/env`;
const OWNER = `sha256:${"a1".repeat(32)}`;
const OWNER_TAGS = { tags: { "hobo.owner": OWNER, team: "payments" } };
const CUSTOMER_TAGS = { tags: { team: "payments" } };

const PARENTS: ReadonlyMap<string, JsonObject> = new Map([
	[STORAGE, { id: STORAGE }],
	[BUS, { id: BUS }],
	[
		TABLES,
		{ id: TABLES, properties: { capabilities: [{ name: "EnableTable" }] } },
	],
]);

interface OwnedProduct {
	readonly proof: "mark" | "recorded-id";
	readonly path: string;
	readonly desired: JsonObject;
	readonly foreign: JsonObject;
	readonly drifted: JsonObject;
	readonly updated: JsonObject;
}

const PRODUCTS: ReadonlyMap<string, OwnedProduct> = new Map([
	[
		AZURE_BLOB_STORAGE_PRODUCT_ID,
		{
			proof: "mark",
			path: `${STORAGE}/blobServices/default/containers/uploads`,
			desired: { storageAccount: "account", publicAccessBlocked: true },
			foreign: {
				properties: { publicAccess: "Blob", metadata: { team: "payments" } },
			},
			drifted: {
				properties: {
					publicAccess: "Blob",
					metadata: { hobo_owner: OWNER, team: "payments" },
				},
			},
			updated: {
				properties: {
					publicAccess: "None",
					metadata: { hobo_owner: OWNER, team: "payments" },
				},
			},
		},
	],
	[
		AZURE_STORAGE_QUEUE_PRODUCT_ID,
		{
			proof: "mark",
			path: `${STORAGE}/queueServices/default/queues/uploads`,
			desired: { storageAccount: "account" },
			foreign: { properties: { metadata: { team: "payments" } } },
			drifted: {
				properties: { metadata: { hobo_owner: OWNER, team: "payments" } },
			},
			updated: {
				properties: { metadata: { hobo_owner: OWNER, team: "payments" } },
			},
		},
	],
	[
		AZURE_SERVICE_BUS_QUEUE_PRODUCT_ID,
		{
			proof: "mark",
			path: `${BUS}/queues/uploads`,
			desired: { namespace: "bus", maxDeliveryCount: 5 },
			foreign: {
				properties: { maxDeliveryCount: 10, userMetadata: "payments" },
			},
			drifted: {
				properties: { maxDeliveryCount: 10, userMetadata: OWNER },
			},
			updated: { properties: { maxDeliveryCount: 5, userMetadata: OWNER } },
		},
	],
	[
		AZURE_SERVICE_BUS_TOPIC_PRODUCT_ID,
		{
			proof: "mark",
			path: `${BUS}/topics/uploads`,
			desired: { namespace: "bus", maxSizeMb: 2048 },
			foreign: { properties: { maxSizeInMegabytes: 1024 } },
			drifted: {
				properties: { maxSizeInMegabytes: 1024, userMetadata: OWNER },
			},
			updated: {
				properties: { maxSizeInMegabytes: 2048, userMetadata: OWNER },
			},
		},
	],
	[
		AZURE_KEY_VAULT_PRODUCT_ID,
		{
			proof: "mark",
			path: `${PROVIDERS}/Microsoft.KeyVault/vaults/uploads`,
			desired: {
				location: "eastus",
				tenantId: "c5d2e8a1-7b4f-4e6a-9c3d-1f0b2a8e6d45",
				rbacAuthorization: true,
			},
			foreign: { ...CUSTOMER_TAGS, properties: {} },
			drifted: { ...OWNER_TAGS, properties: {} },
			updated: { ...OWNER_TAGS, properties: { enableRbacAuthorization: true } },
		},
	],
	[
		AZURE_COSMOS_DB_PRODUCT_ID,
		{
			proof: "mark",
			path: `${PROVIDERS}/Microsoft.DocumentDB/databaseAccounts/uploads`,
			desired: { location: "eastus", multiRegionWrites: true },
			foreign: { ...CUSTOMER_TAGS, properties: {} },
			drifted: { ...OWNER_TAGS, properties: {} },
			updated: {
				...OWNER_TAGS,
				properties: { enableMultipleWriteLocations: true },
			},
		},
	],
	[
		AZURE_COSMOS_TABLE_PRODUCT_ID,
		{
			proof: "recorded-id",
			path: `${TABLES}/tables/uploads`,
			desired: { databaseAccount: "tables", throughputRu: 1000 },
			foreign: {
				properties: {
					resource: { id: "uploads" },
					options: { throughput: 400 },
				},
			},
			drifted: {
				properties: {
					resource: { id: "uploads" },
					options: { throughput: 400 },
				},
			},
			updated: {
				properties: {
					resource: { id: "uploads" },
					options: { throughput: 1000 },
				},
			},
		},
	],
	[
		AZURE_REDIS_CACHE_PRODUCT_ID,
		{
			proof: "mark",
			path: `${PROVIDERS}/Microsoft.Cache/redis/uploads`,
			desired: { location: "eastus", skuName: "Standard", capacity: 2 },
			foreign: {
				...CUSTOMER_TAGS,
				properties: { sku: { name: "Standard", family: "C", capacity: 1 } },
			},
			drifted: {
				...OWNER_TAGS,
				properties: { sku: { name: "Standard", family: "C", capacity: 1 } },
			},
			updated: {
				...OWNER_TAGS,
				properties: { sku: { name: "Standard", family: "C", capacity: 2 } },
			},
		},
	],
	[
		AZURE_CONTAINER_APPS_PRODUCT_ID,
		{
			proof: "mark",
			path: `${PROVIDERS}/Microsoft.App/containerApps/uploads`,
			desired: {
				image: "registry.example/app:2",
				location: "eastus",
				managedEnvironmentId: ENVIRONMENT,
			},
			foreign: {
				...CUSTOMER_TAGS,
				properties: {
					template: { containers: [{ image: "registry.example/app:1" }] },
				},
			},
			drifted: {
				...OWNER_TAGS,
				properties: {
					template: { containers: [{ image: "registry.example/app:1" }] },
				},
			},
			updated: {
				...OWNER_TAGS,
				properties: {
					template: {
						containers: [{ image: "registry.example/app:2", name: "uploads" }],
					},
				},
			},
		},
	],
]);

const registry = azureResolverRegistry({
	subscriptionId: SUBSCRIPTION,
	resourceGroup: "shared",
	resolveCredential: async () => "token",
});

function productOf(productId: string): OwnedProduct {
	const product = PRODUCTS.get(productId);
	if (product === undefined)
		throw new Error(`${productId} has no ownership fixture`);
	return product;
}

function requestFor(productId: string, identity: Partial<OwnershipIdentity>) {
	const { owner, physicalId } = identity;
	return parseResolveRequest({
		ref: {
			slot: "data",
			productId,
			logicalId: "uploads",
			...(physicalId === undefined ? undefined : { physicalId }),
		},
		desired: productOf(productId).desired,
		credentialRef: "owner://AZURE_ARM_ACCESS_TOKEN",
		...(owner === undefined ? undefined : { owner }),
	});
}

function seed(arm: FakeArm, path: string, resource: JsonObject): void {
	arm.resources.set(path, { ...resource, id: path });
}

describeResourceOwnership("azure", {
	registry,
	world: (productId) => {
		const { proof, path, foreign } = productOf(productId);
		const arm = createFakeArm(PARENTS);
		return {
			proof,
			transport: arm.transport,
			request: (identity) => requestFor(productId, identity),
			seedForeign: () => seed(arm, path, foreign),
			inventory: arm.inventory,
		};
	},
});

describe.each(
	registry.list().map((resolver) => ({
		productId: resolver.productId,
		resolver,
		product: productOf(resolver.productId),
	})),
)("$productId", ({ productId, resolver, product }) => {
	it("keeps the mark and the customer's own fields through an update", async () => {
		const arm = createFakeArm(PARENTS);
		seed(arm, product.path, product.drifted);
		await resolver.reconcile(
			requestFor(productId, { owner: OWNER, physicalId: product.path }),
			guardMutations(arm.transport, productId),
		);
		expect(arm.resources.get(product.path)).toEqual({
			...product.updated,
			id: product.path,
		});
	});

	it("reads a foreign resource only for a request that names no owner", async () => {
		const arm = createFakeArm(PARENTS);
		seed(arm, product.path, product.foreign);
		await expect(
			resolver.read?.(requestFor(productId, { owner: OWNER }), arm.transport),
		).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
		const observed = await resolver.read?.(
			requestFor(productId, {}),
			arm.transport,
		);
		expect(observed?.physicalId).toBe(product.path);
	});
});
