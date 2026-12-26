import { parseResolveRequest, type ResourceResolver } from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import { describeResourceOwnership } from "@hobo/testing-conformance/cloud";
import { describe, expect, it } from "vitest";
import {
	GCP_CLOUD_RUN_JOB_PRODUCT_ID,
	GCP_CLOUD_RUN_PRODUCT_ID,
	GCP_CLOUD_SQL_MYSQL_PRODUCT_ID,
	GCP_CLOUD_SQL_POSTGRES_PRODUCT_ID,
	GCP_CLOUD_STORAGE_PRODUCT_ID,
	GCP_CLOUD_TASKS_PRODUCT_ID,
	GCP_MEMORYSTORE_REDIS_PRODUCT_ID,
	GCP_PUBSUB_TOPIC_PRODUCT_ID,
	GCP_SECRET_MANAGER_PRODUCT_ID,
	gcpResolverRegistry,
} from "../src/index.js";
import {
	createFakeGcp,
	FAKE_LOCATION,
	FAKE_PROJECT,
	type FakeProject,
} from "./support/fake-gcp.js";

const OWNER = `sha256:${"a1".repeat(32)}`;
const LABEL = { "hobo-owner": "a1".repeat(20) };
const REGIONAL = `projects/${FAKE_PROJECT}/locations/${FAKE_LOCATION}`;

interface OwnedProduct {
	readonly proof: "mark" | "recorded-id";
	readonly desired: JsonObject;
	readonly key: string;
	readonly foreign: JsonObject;
}

const PRODUCTS: ReadonlyMap<string, OwnedProduct> = new Map<
	string,
	OwnedProduct
>([
	[
		GCP_CLOUD_STORAGE_PRODUCT_ID,
		{
			proof: "mark",
			desired: { location: "US", versioning: true },
			key: "storage.googleapis.com/storage/v1/b/orders",
			foreign: { name: "orders", location: "US" },
		},
	],
	[
		GCP_PUBSUB_TOPIC_PRODUCT_ID,
		{
			proof: "mark",
			desired: { messageRetentionSeconds: 600 },
			key: `pubsub.googleapis.com/v1/projects/${FAKE_PROJECT}/topics/orders`,
			foreign: { name: `projects/${FAKE_PROJECT}/topics/orders` },
		},
	],
	[
		GCP_SECRET_MANAGER_PRODUCT_ID,
		{
			proof: "mark",
			desired: { replication: "automatic" },
			key: `secretmanager.googleapis.com/v1/projects/${FAKE_PROJECT}/secrets/orders`,
			foreign: {
				name: `projects/${FAKE_PROJECT}/secrets/orders`,
				replication: { automatic: {} },
			},
		},
	],
	[
		GCP_CLOUD_TASKS_PRODUCT_ID,
		{
			proof: "recorded-id",
			desired: { location: FAKE_LOCATION, maxAttempts: 5 },
			key: `cloudtasks.googleapis.com/v2/${REGIONAL}/queues/orders`,
			foreign: {
				name: `${REGIONAL}/queues/orders`,
				retryConfig: { maxAttempts: 9 },
			},
		},
	],
	...(
		[
			[GCP_CLOUD_SQL_POSTGRES_PRODUCT_ID, "POSTGRES_15"],
			[GCP_CLOUD_SQL_MYSQL_PRODUCT_ID, "MYSQL_8_0"],
		] as const
	).map(([productId, version]): [string, OwnedProduct] => [
		productId,
		{
			proof: "mark",
			desired: {
				region: FAKE_LOCATION,
				engineVersion: version,
				tier: "db-custom-1-3840",
				storageGb: 20,
			},
			key: `sqladmin.googleapis.com/v1/projects/${FAKE_PROJECT}/instances/orders`,
			foreign: {
				name: "orders",
				region: FAKE_LOCATION,
				databaseVersion: version,
				state: "RUNNABLE",
				settings: { tier: "db-f1-micro", dataDiskSizeGb: "10" },
			},
		},
	]),
	[
		GCP_CLOUD_RUN_PRODUCT_ID,
		{
			proof: "mark",
			desired: { location: FAKE_LOCATION, image: "gcr.io/app/web:v2" },
			key: `run.googleapis.com/v2/${REGIONAL}/services/orders`,
			foreign: {
				name: `${REGIONAL}/services/orders`,
				etag: '"1"',
				template: { containers: [{ image: "gcr.io/app/web:v1" }] },
			},
		},
	],
	[
		GCP_CLOUD_RUN_JOB_PRODUCT_ID,
		{
			proof: "mark",
			desired: { location: FAKE_LOCATION, image: "gcr.io/app/job:v2" },
			key: `run.googleapis.com/v2/${REGIONAL}/jobs/orders`,
			foreign: {
				name: `${REGIONAL}/jobs/orders`,
				etag: '"1"',
				template: {
					template: { containers: [{ image: "gcr.io/app/job:v1" }] },
				},
			},
		},
	],
	[
		GCP_MEMORYSTORE_REDIS_PRODUCT_ID,
		{
			proof: "mark",
			desired: { location: FAKE_LOCATION, memoryGb: 5 },
			key: `redis.googleapis.com/v1/${REGIONAL}/instances/orders`,
			foreign: { name: `${REGIONAL}/instances/orders`, memorySizeGb: 1 },
		},
	],
]);

const registry = gcpResolverRegistry({
	projectId: FAKE_PROJECT,
	resolveCredential: async () => "oauth-token",
});

function productOf(productId: string): OwnedProduct {
	const product = PRODUCTS.get(productId);
	if (product === undefined)
		throw new Error(`${productId} has no ownership fixture`);
	return product;
}

function resolverOf(productId: string): ResourceResolver {
	const resolver = registry.get(productId);
	if (resolver === undefined) throw new Error(`${productId} has no resolver`);
	return resolver;
}

function requestFor(
	productId: string,
	identity: { readonly owner?: string; readonly physicalId?: string },
) {
	return parseResolveRequest({
		ref: {
			slot: "service",
			productId,
			logicalId: "orders",
			...(identity.physicalId === undefined
				? undefined
				: { physicalId: identity.physicalId }),
		},
		desired: productOf(productId).desired,
		credentialRef: "owner://GCP",
		...(identity.owner === undefined ? undefined : { owner: identity.owner }),
	});
}

describeResourceOwnership("gcp", {
	registry,
	world: (productId) => {
		const product = productOf(productId);
		const project: FakeProject = new Map();
		return {
			proof: product.proof,
			transport: createFakeGcp(project),
			request: (identity) => requestFor(productId, identity),
			seedForeign: () => {
				project.set(product.key, product.foreign);
			},
			inventory: () => JSON.stringify([...project]),
		};
	},
});

describe("a resource that already exists", () => {
	it.each([...PRODUCTS.keys()])(
		"%s is not described to a deployment that does not own it",
		async (productId) => {
			const { key, foreign } = productOf(productId);
			const transport = createFakeGcp(new Map([[key, foreign]]));
			await expect(
				resolverOf(productId).read?.(
					requestFor(productId, { owner: OWNER }),
					transport,
				),
			).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
			await expect(
				resolverOf(productId).read?.(requestFor(productId, {}), transport),
			).resolves.toBeDefined();
		},
	);

	it.each([GCP_SECRET_MANAGER_PRODUCT_ID, GCP_CLOUD_TASKS_PRODUCT_ID])(
		"%s is refused when it appears between the lookup and the create",
		async (productId) => {
			const { key, foreign } = productOf(productId);
			const project: FakeProject = new Map();
			const transport = createFakeGcp(project);
			await expect(
				resolverOf(productId).reconcile(
					requestFor(productId, { owner: OWNER }),
					async (request) => {
						if (request.authority === "create") project.set(key, foreign);
						return transport(request);
					},
				),
			).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
			expect([...project]).toEqual([[key, foreign]]);
		},
	);
});

describe("an update of HoBo's own resource", () => {
	const labelled = { labels: { ...LABEL, team: "orders" } };
	const annotated = {
		annotations: { "hobo.dev/owner": OWNER, team: "orders" },
	};
	const userLabelled = { userLabels: { ...LABEL, team: "orders" } };
	it.each([
		[GCP_CLOUD_STORAGE_PRODUCT_ID, labelled, labelled],
		[GCP_PUBSUB_TOPIC_PRODUCT_ID, labelled, labelled],
		[GCP_MEMORYSTORE_REDIS_PRODUCT_ID, labelled, labelled],
		[
			GCP_CLOUD_SQL_POSTGRES_PRODUCT_ID,
			{ settings: { dataDiskSizeGb: "10", ...userLabelled } },
			{ settings: userLabelled },
		],
		[GCP_CLOUD_RUN_PRODUCT_ID, annotated, annotated],
		[GCP_CLOUD_RUN_JOB_PRODUCT_ID, annotated, annotated],
	])(
		"%s keeps the mark and the customer's own",
		async (productId, marked, kept) => {
			const { key, foreign } = productOf(productId);
			const project: FakeProject = new Map([[key, { ...foreign, ...marked }]]);
			const { action } = await resolverOf(productId).reconcile(
				requestFor(productId, { owner: OWNER }),
				createFakeGcp(project),
			);
			expect(action).toBe("update");
			expect(project.get(key)).toMatchObject(kept);
		},
	);

	it("keeps a Cloud Run mark when the request names no owner", async () => {
		const { key, foreign } = productOf(GCP_CLOUD_RUN_PRODUCT_ID);
		const project: FakeProject = new Map([
			[key, { ...foreign, annotations: { "hobo.dev/owner": OWNER } }],
		]);
		await resolverOf(GCP_CLOUD_RUN_PRODUCT_ID).reconcile(
			requestFor(GCP_CLOUD_RUN_PRODUCT_ID, {
				physicalId: `${REGIONAL}/services/orders`,
			}),
			createFakeGcp(project),
		);
		expect(project.get(key)).toMatchObject({
			annotations: { "hobo.dev/owner": OWNER },
			template: { containers: [{ image: "gcr.io/app/web:v2" }] },
		});
	});
});
