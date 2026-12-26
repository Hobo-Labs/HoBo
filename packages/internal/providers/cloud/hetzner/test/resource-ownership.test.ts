import {
	type HttpTransport,
	parseResolveRequest,
	type ResolveRequest,
	type ResourceResolver,
	resourceOwnerMark,
	resourceOwnerNameMark,
} from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import { describeResourceOwnership } from "@hobo/testing-conformance/cloud";
import { describe, expect, it } from "vitest";
import {
	HETZNER_CLOUD_SERVER_PRODUCT_ID,
	HETZNER_LOAD_BALANCER_PRODUCT_ID,
	HETZNER_OBJECT_STORAGE_PRODUCT_ID,
	HETZNER_STORAGE_BOX_PRODUCT_ID,
	HETZNER_VOLUME_PRODUCT_ID,
	hetznerResolverRegistry,
} from "../src/index.js";
import {
	type FakeCollection,
	type FakeHetzner,
	fakeHetzner,
} from "./support/fake-hetzner.js";

const OWNER = `sha256:${"e".repeat(64)}`;

const registry = hetznerResolverRegistry({
	resolveCredential: async () => "fake-token",
	resolveObjectStorageCredential: async () => ({
		accessKeyId: "fake-access",
		secretAccessKey: "fake-secret",
	}),
	resolveStorageBoxPassword: async () => "fake-password",
	nowMs: 0,
});

function resolverFor(productId: string): ResourceResolver {
	const resolver = registry.get(productId);
	if (resolver === undefined) throw new Error(`no resolver for ${productId}`);
	return resolver;
}

interface OwnedProduct {
	readonly proof: "mark" | "recorded-id";
	readonly desired: JsonObject;
	readonly seed: (account: FakeHetzner) => void;
}

const customers =
	(collection: FakeCollection, record: JsonObject = {}) =>
	({ records }: FakeHetzner) =>
		records
			.get(collection)
			?.set("7", { id: 7, name: "uploads", labels: {}, ...record });

const PRODUCTS: ReadonlyMap<string, OwnedProduct> = new Map([
	[
		HETZNER_CLOUD_SERVER_PRODUCT_ID,
		{
			proof: "mark",
			desired: {
				location: "fsn1",
				serverType: "cx22",
				image: "ubuntu-24.04",
				labels: { team: "payments" },
			},
			seed: customers("servers"),
		},
	],
	[
		HETZNER_LOAD_BALANCER_PRODUCT_ID,
		{
			proof: "mark",
			desired: {
				location: "fsn1",
				loadBalancerType: "lb11",
				algorithm: "least_connections",
			},
			seed: customers("load_balancers", { algorithm: { type: "round_robin" } }),
		},
	],
	[
		HETZNER_VOLUME_PRODUCT_ID,
		{
			proof: "mark",
			desired: { location: "fsn1", sizeGb: 20 },
			seed: customers("volumes", { size: 10 }),
		},
	],
	[
		HETZNER_STORAGE_BOX_PRODUCT_ID,
		{
			proof: "mark",
			desired: { location: "fsn1", storageBoxType: "bx21" },
			seed: customers("storage_boxes", { storage_box_type: "bx11" }),
		},
	],
	[
		HETZNER_OBJECT_STORAGE_PRODUCT_ID,
		{
			proof: "recorded-id",
			desired: { location: "fsn1" },
			seed: ({ buckets }) => buckets.add("fsn1/uploads"),
		},
	],
]);

function productFor(productId: string): OwnedProduct {
	const product = PRODUCTS.get(productId);
	if (product === undefined) throw new Error(`no world for ${productId}`);
	return product;
}

function requestFor(
	productId: string,
	identity: { readonly owner?: string; readonly physicalId?: string },
	desired: JsonObject = {},
): ResolveRequest {
	const { owner, physicalId } = identity;
	return parseResolveRequest({
		ref: {
			slot: "service",
			productId,
			logicalId: "uploads",
			...(physicalId !== undefined && { physicalId }),
		},
		desired: { ...productFor(productId).desired, ...desired },
		credentialRef: "owner://HCLOUD_TOKEN",
		...(owner !== undefined && { owner }),
	});
}

describeResourceOwnership("Hetzner", {
	registry,
	world: (productId) => {
		const product = productFor(productId);
		const account = fakeHetzner();
		return {
			proof: product.proof,
			transport: account.transport,
			request: (identity) => requestFor(productId, identity),
			seedForeign: () => product.seed(account),
			inventory: account.inventory,
		};
	},
});

it.each([HETZNER_CLOUD_SERVER_PRODUCT_ID, HETZNER_OBJECT_STORAGE_PRODUCT_ID])(
	"never recreates %s if the pinned resource disappears after the first read",
	async (productId) => {
		const account = fakeHetzner();
		const resolver = resolverFor(productId);
		const { physicalId } = await resolver.reconcile(
			requestFor(productId, { owner: OWNER }),
			account.transport,
		);
		const methods: string[] = [];
		const disappearing: HttpTransport = async (request) => {
			methods.push(request.method);
			const response = await account.transport(request);
			if (methods.length === 1) {
				if (productId === HETZNER_OBJECT_STORAGE_PRODUCT_ID)
					account.buckets.delete(physicalId);
				else account.records.get("servers")?.delete(physicalId);
			}
			return response;
		};
		await expect(
			resolver.reconcile(
				requestFor(productId, { owner: OWNER, physicalId }),
				disappearing,
			),
		).rejects.toMatchObject({ code: "RESOLVER_PROVIDER_REJECTED" });
		const probe =
			productId === HETZNER_OBJECT_STORAGE_PRODUCT_ID ? "HEAD" : "GET";
		expect(methods).toEqual([probe, probe]);
	},
);

describe("reading a resource HoBo did not create", () => {
	it.each([...PRODUCTS.keys()])(
		"%s is refused to a deployment and shown to an observer",
		async (productId) => {
			const account = fakeHetzner();
			productFor(productId).seed(account);
			const resolver = resolverFor(productId);
			await expect(
				resolver.read?.(
					requestFor(productId, { owner: OWNER }),
					account.transport,
				),
			).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
			await expect(
				resolver.read?.(requestFor(productId, {}), account.transport),
			).resolves.toMatchObject({ action: "adopt" });
		},
	);
});

it("writes one short owner label next to the customer's own labels", async () => {
	const account = fakeHetzner();
	const request = requestFor(HETZNER_CLOUD_SERVER_PRODUCT_ID, { owner: OWNER });
	if (request.owner === undefined) throw new Error("the request has an owner");
	await resolverFor(HETZNER_CLOUD_SERVER_PRODUCT_ID).reconcile(
		request,
		account.transport,
	);
	expect(
		[...(account.records.get("servers")?.values() ?? [])].map(
			({ labels }) => labels,
		),
	).toEqual([
		{ team: "payments", "hobo-owner": resourceOwnerMark(request.owner) },
	]);
});

it("refuses an owner label the request tries to set itself", async () => {
	const account = fakeHetzner();
	await expect(
		resolverFor(HETZNER_VOLUME_PRODUCT_ID).reconcile(
			requestFor(
				HETZNER_VOLUME_PRODUCT_ID,
				{ owner: OWNER },
				{ labels: { "hobo-owner": "someone" } },
			),
			account.transport,
		),
	).rejects.toMatchObject({ code: "RESOLVER_PRODUCT_UNSUPPORTED" });
});

it("keeps a raced bucket whose generated name carries this deployment's owner", async () => {
	const account = fakeHetzner();
	const { owner } = requestFor(HETZNER_OBJECT_STORAGE_PRODUCT_ID, {
		owner: OWNER,
	});
	if (owner === undefined) throw new Error("the request has an owner");
	const name = `hobo-${resourceOwnerNameMark(owner)}`;
	const appearing: HttpTransport = async (request) => {
		if (request.method === "PUT") account.buckets.add(`fsn1/${name}`);
		return account.transport(request);
	};
	await expect(
		resolverFor(HETZNER_OBJECT_STORAGE_PRODUCT_ID).reconcile(
			requestFor(HETZNER_OBJECT_STORAGE_PRODUCT_ID, { owner }, { name }),
			appearing,
		),
	).resolves.toMatchObject({
		action: "adopt",
		physicalId: `fsn1/${name}`,
	});
});

it("leaves a customer's bucket at another location alone when the location changes", async () => {
	const account = fakeHetzner();
	const resolver = resolverFor(HETZNER_OBJECT_STORAGE_PRODUCT_ID);
	const { physicalId } = await resolver.reconcile(
		requestFor(HETZNER_OBJECT_STORAGE_PRODUCT_ID, { owner: OWNER }),
		account.transport,
	);
	account.buckets.add("hel1/uploads");
	const before = account.inventory();
	const moved = requestFor(
		HETZNER_OBJECT_STORAGE_PRODUCT_ID,
		{ owner: OWNER, physicalId },
		{ location: "hel1" },
	);
	for (const operation of ["reconcile", "delete"] as const)
		await expect(
			resolver[operation](moved, account.transport),
		).rejects.toMatchObject({
			code: "RESOLVER_PRODUCT_UNSUPPORTED",
			message: expect.stringContaining('"fsn1/uploads"'),
		});
	expect(account.inventory()).toBe(before);
});
