import { parseResolveRequest } from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import {
	describeResourceOwnership,
	type OwnershipIdentity,
} from "@hobo/testing-conformance/cloud";
import { describe, expect, it } from "vitest";
import {
	CLOUDFLARE_CRON_TRIGGERS_PRODUCT_ID,
	CLOUDFLARE_D1_PRODUCT_ID,
	CLOUDFLARE_KV_PRODUCT_ID,
	CLOUDFLARE_PAGES_PRODUCT_ID,
	CLOUDFLARE_QUEUES_PRODUCT_ID,
	CLOUDFLARE_R2_PRODUCT_ID,
	CLOUDFLARE_WORKERS_PRODUCT_ID,
	cloudflareResolverRegistry,
} from "../src/index.js";
import {
	createFakeCloudflare,
	emptyAccount,
	FAKE_ACCOUNT,
	type FakeAccount,
	inventoryOf,
} from "./support/fake-cloudflare.js";

const NAME = "uploads";
const OWNER = `sha256:${"a1".repeat(32)}`;
const OWNER_TAG = `hobo-owner=${"a1".repeat(20)}`;
const SCRIPT = "export default { fetch: () => new Response('hobo') };";
const CUSTOMER_WORKER = {
	script: "export default { fetch: () => new Response('theirs') };",
	mainModule: "worker.js",
	tags: ["team-web"],
	workersDev: false,
};
const CRON = "*/15 * * * *";

interface OwnedProduct {
	readonly slot: string;
	readonly proof: "mark" | "recorded-id" | "never-mutates";
	readonly desired: JsonObject;
	readonly seed: (account: FakeAccount) => void;
}

const PRODUCTS: ReadonlyMap<string, OwnedProduct> = new Map<
	string,
	OwnedProduct
>([
	[
		CLOUDFLARE_R2_PRODUCT_ID,
		{
			slot: "bucket",
			proof: "recorded-id",
			desired: {},
			seed: ({ buckets }) =>
				buckets.set(NAME, { name: NAME, location: "WEUR" }),
		},
	],
	[
		CLOUDFLARE_D1_PRODUCT_ID,
		{
			slot: "data",
			proof: "recorded-id",
			desired: { readReplication: true },
			seed: ({ databases }) =>
				databases.set("d1-theirs", { uuid: "d1-theirs", name: NAME }),
		},
	],
	[
		CLOUDFLARE_KV_PRODUCT_ID,
		{
			slot: "kv",
			proof: "recorded-id",
			desired: {},
			seed: ({ namespaces }) =>
				namespaces.set("kv-theirs", { id: "kv-theirs", title: NAME }),
		},
	],
	[
		CLOUDFLARE_QUEUES_PRODUCT_ID,
		{
			slot: "queue",
			proof: "recorded-id",
			desired: { deliveryDelaySeconds: 30 },
			seed: ({ queues }) =>
				queues.set("queue-theirs", {
					queue_id: "queue-theirs",
					queue_name: NAME,
				}),
		},
	],
	[
		CLOUDFLARE_PAGES_PRODUCT_ID,
		{
			slot: "web",
			proof: "recorded-id",
			desired: { productionBranch: "release" },
			seed: ({ projects }) =>
				projects.set(NAME, { name: NAME, production_branch: "main" }),
		},
	],
	[
		CLOUDFLARE_WORKERS_PRODUCT_ID,
		{
			slot: "service",
			proof: "mark",
			desired: {
				script: SCRIPT,
				workersDev: true,
			},
			seed: ({ workers }) => workers.set(NAME, CUSTOMER_WORKER),
		},
	],
	[
		CLOUDFLARE_CRON_TRIGGERS_PRODUCT_ID,
		{
			slot: "schedule",
			proof: "never-mutates",
			desired: { target: "api", cron: CRON },
			seed: ({ schedules }) => schedules.set("api", [CRON]),
		},
	],
]);

const registry = cloudflareResolverRegistry({
	accountId: FAKE_ACCOUNT,
	resolveCredential: async () => "cf-token-value",
});

function subject(productId: string) {
	const product = PRODUCTS.get(productId);
	const resolver = registry.get(productId);
	if (product === undefined || resolver === undefined)
		throw new Error(`no ownership world for ${productId}`);
	const request = (
		identity: Partial<OwnershipIdentity>,
		desired: JsonObject = product.desired,
	) =>
		parseResolveRequest({
			ref: {
				slot: product.slot,
				productId,
				logicalId: NAME,
				...(identity.physicalId === undefined
					? undefined
					: { physicalId: identity.physicalId }),
			},
			desired,
			credentialRef: "owner://CLOUDFLARE_API_TOKEN",
			...(identity.owner === undefined ? undefined : { owner: identity.owner }),
		});
	return { product, resolver, request };
}

describeResourceOwnership("cloudflare", {
	registry,
	world: (productId) => {
		const { product, request } = subject(productId);
		const account = emptyAccount();
		return {
			proof: product.proof,
			transport: createFakeCloudflare(account),
			request: (identity) => request(identity),
			seedForeign: () => product.seed(account),
			inventory: () => inventoryOf(account),
		};
	},
});

describe("a name recorded in another scope", () => {
	it.each([
		["bucket", CLOUDFLARE_R2_PRODUCT_ID, "acct-old/uploads", {}],
		["Pages project", CLOUDFLARE_PAGES_PRODUCT_ID, "acct-old/uploads", {}],
		["Worker", CLOUDFLARE_WORKERS_PRODUCT_ID, "acct-old/uploads", {}],
		[
			"bucket of another jurisdiction",
			CLOUDFLARE_R2_PRODUCT_ID,
			`${FAKE_ACCOUNT}/uploads`,
			{ jurisdiction: "eu" },
		],
	] as const)(
		"does not prove the same-named %s here",
		async (_label, productId, physicalId, desired) => {
			const account = emptyAccount();
			PRODUCTS.get(productId)?.seed(account);
			const before = inventoryOf(account);
			const fake = createFakeCloudflare(account);
			let calls = 0;
			const { product, resolver, request } = subject(productId);
			const recorded = request(
				{ owner: OWNER, physicalId },
				{ ...product.desired, ...desired },
			);
			for (const act of [resolver.reconcile, resolver.delete])
				await expect(
					act(recorded, (call) => {
						calls += 1;
						return fake(call);
					}),
				).rejects.toMatchObject({ code: "RESOLVER_PRODUCT_UNSUPPORTED" });
			expect(calls).toBe(0);
			expect(inventoryOf(account)).toBe(before);
		},
	);
});

describe("reading a resource HoBo did not create", () => {
	it.each(
		[...PRODUCTS]
			.filter(([, product]) => product.proof !== "never-mutates")
			.map(([productId]) => productId),
	)("%s refuses it to an owner and shows it to an observer", async (id) => {
		const { product, resolver, request } = subject(id);
		const account = emptyAccount();
		product.seed(account);
		const transport = createFakeCloudflare(account);
		await expect(
			resolver.read?.(request({ owner: OWNER }), transport),
		).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
		await expect(
			resolver.read?.(request({}), transport),
		).resolves.toBeDefined();
	});
});

describe("a Worker's tags", () => {
	const { resolver, request } = subject(CLOUDFLARE_WORKERS_PRODUCT_ID);

	it("keep the customer's own when HoBo uploads a new version", async () => {
		const account = emptyAccount();
		account.workers.set(NAME, {
			...CUSTOMER_WORKER,
			tags: ["team-web", OWNER_TAG],
		});
		const updated = await resolver.reconcile(
			request({ owner: OWNER }),
			createFakeCloudflare(account),
		);
		expect(updated.action).toBe("update");
		expect(account.workers.get(NAME)).toMatchObject({
			script: SCRIPT,
			tags: ["team-web", OWNER_TAG],
		});
	});

	it("prove nothing when two owners are named", async () => {
		const account = emptyAccount();
		account.workers.set(NAME, {
			...CUSTOMER_WORKER,
			tags: [OWNER_TAG, `hobo-owner=${"b2".repeat(20)}`],
		});
		const before = inventoryOf(account);
		await expect(
			resolver.delete(request({ owner: OWNER }), createFakeCloudflare(account)),
		).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
		expect(inventoryOf(account)).toBe(before);
	});

	it("are not needed by a caller that sends no owner and creates the Worker", async () => {
		const account = emptyAccount();
		const created = await resolver.reconcile(
			request({}),
			createFakeCloudflare(account),
		);
		expect(created.outputs.workersDev).toBe(true);
		expect(account.workers.get(NAME)?.tags).toEqual([]);
	});
});
