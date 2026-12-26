import {
	type HttpTransport,
	parseResolveRequest,
	type ResolveRequest,
	type ResourceResolver,
	resourceOwnerMark,
} from "@hobo/core";
import { isJsonObject, type JsonObject } from "@hobo/core/json";
import { describeResourceOwnership } from "@hobo/testing-conformance/cloud";
import { describe, expect, it } from "vitest";
import {
	DIGITALOCEAN_APP_JOB_PRODUCT_ID,
	DIGITALOCEAN_APP_SERVICE_PRODUCT_ID,
	DIGITALOCEAN_APP_STATIC_SITE_PRODUCT_ID,
	DIGITALOCEAN_APP_WORKER_PRODUCT_ID,
	DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
	DIGITALOCEAN_DROPLET_PRODUCT_ID,
	DIGITALOCEAN_FIREWALL_PRODUCT_ID,
	DIGITALOCEAN_FUNCTIONS_PRODUCT_ID,
	DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
	DIGITALOCEAN_LOAD_BALANCER_PRODUCT_ID,
	DIGITALOCEAN_MANAGED_MONGODB_PRODUCT_ID,
	DIGITALOCEAN_MANAGED_MYSQL_PRODUCT_ID,
	DIGITALOCEAN_MANAGED_OPENSEARCH_PRODUCT_ID,
	DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID,
	DIGITALOCEAN_MANAGED_VALKEY_PRODUCT_ID,
	DIGITALOCEAN_SPACES_PRODUCT_ID,
	DIGITALOCEAN_VPC_PRODUCT_ID,
	digitaloceanResolverRegistry,
} from "../src/index.js";
import {
	type FakeCollection,
	type FakeDigitalOcean,
	FUNCTIONS_NAMESPACE_ID,
	fakeDigitalOcean,
	fakeFunction,
	functionKey,
} from "./support/fake-digitalocean.js";

const OWNER = `sha256:${"e".repeat(64)}`;
const OTHER_OWNER = `sha256:${"f".repeat(64)}`;
const ownerEnv = (value: string) => ({
	key: "HOBO_OWNERSHIP_REF",
	value,
	type: "GENERAL",
	scope: "RUN_TIME",
});
const ACTION = { exec: { kind: "nodejs:default", code: "function main(){}" } };

const registry = digitaloceanResolverRegistry({
	resolveCredential: async () => "fake-token",
	resolveSpacesCredential: async () => ({
		accessKeyId: "fake-access",
		secretAccessKey: "fake-secret",
	}),
	nowMs: () => 0,
});

function resolverFor(productId: string): ResourceResolver {
	const resolver = registry.get(productId);
	if (resolver === undefined) throw new Error(`no resolver for ${productId}`);
	return resolver;
}

function put(
	account: FakeDigitalOcean,
	collection: FakeCollection,
	record: JsonObject & { readonly id: string },
): void {
	account.records.get(collection)?.set(record.id, record);
}

interface OwnedProduct {
	readonly proof: "mark" | "recorded-id";
	readonly desired: JsonObject;
	readonly prepare?: (account: FakeDigitalOcean) => void;
	readonly seed: (account: FakeDigitalOcean) => void;
	readonly deployParent?: (account: FakeDigitalOcean, owner: string) => void;
	readonly inventory?: (account: FakeDigitalOcean) => string;
}

const named = (collection: FakeCollection) => (account: FakeDigitalOcean) =>
	put(account, collection, {
		id: "7",
		name: "uploads",
		size: "small",
		size_gigabytes: 1,
	});

const DATABASE: OwnedProduct = {
	proof: "mark",
	desired: { region: "nyc3", size: "db-s-1vcpu-1gb" },
	seed: named("databases"),
};
const APP: OwnedProduct = {
	proof: "mark",
	desired: { spec: { services: [{ name: "web" }] } },
	seed: (account) =>
		put(account, "apps", {
			id: "7",
			spec: { name: "uploads", services: [{ name: "customer" }] },
		}),
};
const shopApp = (extra: JsonObject = {}) => ({
	id: "5",
	spec: {
		name: "shop",
		services: [{ name: "web" }],
		envs: [ownerEnv(OWNER)],
		...extra,
	},
});
const specOf = (account: FakeDigitalOcean, id: string): JsonObject => {
	const spec = account.records.get("apps")?.get(id)?.spec;
	if (!isJsonObject(spec)) throw new Error(`no app ${id}`);
	return spec;
};
const component = (kind: "workers" | "jobs"): OwnedProduct => ({
	proof: "mark",
	desired: { appName: "shop", component: { instance_count: 2 } },
	prepare: (account) => put(account, "apps", shopApp({ [kind]: [] })),
	seed: (account) =>
		put(
			account,
			"apps",
			shopApp({ [kind]: [{ name: "uploads", instance_count: 1 }] }),
		),
	deployParent: (account, owner) =>
		put(account, "apps", {
			id: "5",
			spec: { ...specOf(account, "5"), envs: [ownerEnv(owner)] },
		}),
	inventory: (account) => {
		const { envs: _parentMark, ...rest } = specOf(account, "5");
		return JSON.stringify(rest);
	},
});

const PRODUCTS: ReadonlyMap<string, OwnedProduct> = new Map([
	[DIGITALOCEAN_MANAGED_MONGODB_PRODUCT_ID, DATABASE],
	[DIGITALOCEAN_MANAGED_MYSQL_PRODUCT_ID, DATABASE],
	[DIGITALOCEAN_MANAGED_OPENSEARCH_PRODUCT_ID, DATABASE],
	[DIGITALOCEAN_MANAGED_POSTGRES_PRODUCT_ID, DATABASE],
	[DIGITALOCEAN_MANAGED_VALKEY_PRODUCT_ID, DATABASE],
	[DIGITALOCEAN_APP_SERVICE_PRODUCT_ID, APP],
	[DIGITALOCEAN_APP_STATIC_SITE_PRODUCT_ID, APP],
	[DIGITALOCEAN_APP_WORKER_PRODUCT_ID, component("workers")],
	[DIGITALOCEAN_APP_JOB_PRODUCT_ID, component("jobs")],
	[
		DIGITALOCEAN_DROPLET_PRODUCT_ID,
		{
			proof: "mark",
			desired: { region: "nyc3", size: "small", image: "ubuntu-24-04-x64" },
			seed: named("droplets"),
		},
	],
	[
		DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
		{
			proof: "mark",
			desired: { region: "nyc3", sizeGigabytes: 10 },
			seed: named("volumes"),
		},
	],
	[
		DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
		{
			proof: "mark",
			desired: { region: "nyc3", version: "1.33", size: "small" },
			seed: named("kubernetes_clusters"),
		},
	],
	[
		DIGITALOCEAN_VPC_PRODUCT_ID,
		{
			proof: "mark",
			desired: { region: "nyc3" },
			seed: named("vpcs"),
		},
	],
	[
		DIGITALOCEAN_FIREWALL_PRODUCT_ID,
		{
			proof: "recorded-id",
			desired: {
				targetTag: "hobo-server:api",
				outbound: [{ protocol: "tcp", ports: "443", addresses: ["::/0"] }],
			},
			seed: named("firewalls"),
		},
	],
	[
		DIGITALOCEAN_LOAD_BALANCER_PRODUCT_ID,
		{
			proof: "recorded-id",
			desired: { region: "nyc3", algorithm: "round_robin" },
			seed: named("load_balancers"),
		},
	],
	[
		DIGITALOCEAN_SPACES_PRODUCT_ID,
		{
			proof: "recorded-id",
			desired: { region: "nyc3" },
			seed: ({ buckets }) => buckets.add("nyc3/uploads"),
		},
	],
	[
		DIGITALOCEAN_FUNCTIONS_PRODUCT_ID,
		{
			proof: "mark",
			desired: { namespaceId: FUNCTIONS_NAMESPACE_ID, action: ACTION },
			seed: ({ functions }) =>
				functions.set(
					functionKey("uploads"),
					fakeFunction(`fn-${FUNCTIONS_NAMESPACE_ID}`, "uploads", {
						exec: { kind: "python:default", code: "customer" },
						annotations: [],
					}),
				),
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
	desired: JsonObject = productFor(productId).desired,
): ResolveRequest {
	const { owner, physicalId } = identity;
	return parseResolveRequest({
		ref: {
			slot: "service",
			productId,
			logicalId: "uploads",
			...(physicalId !== undefined && { physicalId }),
		},
		desired,
		credentialRef: "owner://DIGITALOCEAN_TOKEN",
		...(owner !== undefined && { owner }),
	});
}

describeResourceOwnership("DigitalOcean", {
	registry,
	world: (productId) => {
		const product = productFor(productId);
		const account = fakeDigitalOcean();
		product.prepare?.(account);
		return {
			proof: product.proof,
			transport: account.transport,
			request: (identity) => {
				product.deployParent?.(account, identity.owner);
				return requestFor(productId, identity);
			},
			seedForeign: () => product.seed(account),
			inventory: () => product.inventory?.(account) ?? account.inventory(),
		};
	},
});

it.each([
	DIGITALOCEAN_DROPLET_PRODUCT_ID,
	DIGITALOCEAN_SPACES_PRODUCT_ID,
	DIGITALOCEAN_FUNCTIONS_PRODUCT_ID,
	DIGITALOCEAN_APP_WORKER_PRODUCT_ID,
	DIGITALOCEAN_APP_JOB_PRODUCT_ID,
])(
	"never recreates %s if the pinned resource disappears after the first read",
	async (productId) => {
		const product = productFor(productId);
		const account = fakeDigitalOcean();
		product.prepare?.(account);
		const resolver = resolverFor(productId);
		const { physicalId } = await resolver.reconcile(
			requestFor(productId, { owner: OWNER }),
			account.transport,
		);
		const probes =
			productId === DIGITALOCEAN_FUNCTIONS_PRODUCT_ID
				? ["GET", "GET"]
				: [productId === DIGITALOCEAN_SPACES_PRODUCT_ID ? "HEAD" : "GET"];
		const methods: string[] = [];
		const disappearing: HttpTransport = async (request) => {
			methods.push(request.method);
			const response = await account.transport(request);
			if (methods.length === probes.length) {
				if (productId === DIGITALOCEAN_FUNCTIONS_PRODUCT_ID)
					account.functions.delete(physicalId);
				else if (productId === DIGITALOCEAN_SPACES_PRODUCT_ID)
					account.buckets.delete(physicalId);
				else if (productId === DIGITALOCEAN_DROPLET_PRODUCT_ID)
					account.records.get("droplets")?.delete(physicalId);
				else product.prepare?.(account);
			}
			return response;
		};
		await expect(
			resolver.reconcile(
				requestFor(productId, { owner: OWNER, physicalId }),
				disappearing,
			),
		).rejects.toMatchObject({ code: "RESOLVER_PROVIDER_REJECTED" });
		expect(methods).toEqual([...probes, ...probes]);
	},
);

describe("reading a resource HoBo did not create", () => {
	it.each([...PRODUCTS.keys()])(
		"%s is refused to a deployment and shown to an observer",
		async (productId) => {
			const account = fakeDigitalOcean();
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

describe("a function that appears between the read and the create", () => {
	const uploads = functionKey("uploads");
	const appearing = (account: FakeDigitalOcean, action: JsonObject) => {
		const transport: HttpTransport = async (request) => {
			if (request.method === "PUT" && !account.functions.has(uploads))
				account.functions.set(uploads, action);
			return account.transport(request);
		};
		return transport;
	};
	const request = requestFor(DIGITALOCEAN_FUNCTIONS_PRODUCT_ID, {
		owner: OWNER,
	});

	it("is refused when a customer created it", async () => {
		const account = fakeDigitalOcean();
		const theirs = fakeFunction(`fn-${FUNCTIONS_NAMESPACE_ID}`, "uploads", {
			exec: { kind: "go:default" },
			annotations: [],
		});
		await expect(
			resolverFor(DIGITALOCEAN_FUNCTIONS_PRODUCT_ID).reconcile(
				request,
				appearing(account, theirs),
			),
		).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
		expect(account.functions.get(uploads)).toEqual(theirs);
	});

	it("is kept when this deployment created it", async () => {
		const account = fakeDigitalOcean();
		const outcome = await resolverFor(
			DIGITALOCEAN_FUNCTIONS_PRODUCT_ID,
		).reconcile(
			request,
			appearing(
				account,
				fakeFunction(`fn-${FUNCTIONS_NAMESPACE_ID}`, "uploads", {
					...ACTION,
					annotations: [{ key: "hobo-owner", value: OWNER }],
				}),
			),
		);
		expect(outcome.action).toBe("adopt");
	});
});

describe("an update keeps the owner marks", () => {
	it.each([
		[
			DIGITALOCEAN_APP_SERVICE_PRODUCT_ID,
			{ spec: { services: [{ name: "web", instance_count: 3 }] } },
		],
		[
			DIGITALOCEAN_APP_WORKER_PRODUCT_ID,
			{ appName: "shop", component: { instance_count: 3 } },
		],
		[
			DIGITALOCEAN_FUNCTIONS_PRODUCT_ID,
			{
				namespaceId: FUNCTIONS_NAMESPACE_ID,
				action: { exec: { ...ACTION.exec, code: "function main(){return 1}" } },
			},
		],
	])(
		"%s keeps its mark when only the recorded id names it",
		async (productId, changed) => {
			const account = fakeDigitalOcean();
			productFor(productId).prepare?.(account);
			const resolver = resolverFor(productId);
			const { physicalId } = await resolver.reconcile(
				requestFor(productId, { owner: OWNER }),
				account.transport,
			);
			const updated = await resolver.reconcile(
				requestFor(productId, { physicalId }, changed),
				account.transport,
			);
			expect(updated.action).toBe("update");
			await expect(
				resolver.read?.(
					requestFor(productId, { owner: OWNER }),
					account.transport,
				),
			).resolves.toBeDefined();
		},
	);

	it("leaves the workers HoBo added when the app itself changes", async () => {
		const account = fakeDigitalOcean();
		const worker = { name: "mailer", envs: [ownerEnv(OWNER)] };
		put(account, "apps", {
			id: "7",
			spec: {
				name: "uploads",
				envs: [ownerEnv(OWNER)],
				workers: [{ name: "stale" }, worker],
			},
		});
		await resolverFor(DIGITALOCEAN_APP_SERVICE_PRODUCT_ID).reconcile(
			requestFor(DIGITALOCEAN_APP_SERVICE_PRODUCT_ID, { owner: OWNER }),
			account.transport,
		);
		expect(account.records.get("apps")?.get("7")?.spec).toMatchObject({
			services: [{ name: "web" }],
			workers: [worker],
		});
	});
});

describe("a recorded id at another region or namespace", () => {
	const otherNamespace = "dddddddd-dddd-eeee-ffff-000000000000";
	const scopes: readonly (readonly [
		string,
		JsonObject,
		(account: FakeDigitalOcean) => void,
	])[] = [
		[
			DIGITALOCEAN_SPACES_PRODUCT_ID,
			{ region: "sfo3" },
			({ buckets }) => buckets.add("sfo3/uploads"),
		],
		[
			DIGITALOCEAN_FUNCTIONS_PRODUCT_ID,
			{ namespaceId: otherNamespace, action: ACTION },
			({ functions }) =>
				functions.set(
					functionKey("uploads", otherNamespace),
					fakeFunction(`fn-${otherNamespace}`, "uploads", {
						exec: { kind: "go:default" },
						annotations: [],
					}),
				),
		],
	];
	it.each(scopes)(
		"%s leaves the customer's resource there alone",
		async (productId, moved, seedElsewhere) => {
			const account = fakeDigitalOcean();
			const resolver = resolverFor(productId);
			const { physicalId } = await resolver.reconcile(
				requestFor(productId, { owner: OWNER }),
				account.transport,
			);
			seedElsewhere(account);
			const before = account.inventory();
			const request = requestFor(
				productId,
				{ owner: OWNER, physicalId },
				moved,
			);
			for (const operation of ["reconcile", "delete"] as const)
				await expect(
					resolver[operation](request, account.transport),
				).rejects.toMatchObject({
					code: "RESOLVER_PRODUCT_UNSUPPORTED",
					message: expect.stringContaining(physicalId),
				});
			expect(account.inventory()).toBe(before);
		},
	);
});

describe("an app that holds another resource's worker or job", () => {
	const APP_REQUEST = requestFor(DIGITALOCEAN_APP_SERVICE_PRODUCT_ID, {
		owner: OWNER,
	});
	const app = resolverFor(DIGITALOCEAN_APP_SERVICE_PRODUCT_ID);
	const holding = (kind: "workers" | "jobs", owner: string) => {
		const account = fakeDigitalOcean();
		put(account, "apps", {
			id: "7",
			spec: {
				name: "uploads",
				services: [{ name: "web" }],
				envs: [ownerEnv(OWNER)],
				[kind]: [{ name: "mailer", envs: [ownerEnv(owner)] }],
			},
		});
		return account;
	};
	const authoring = (mailer: JsonObject) =>
		requestFor(
			DIGITALOCEAN_APP_SERVICE_PRODUCT_ID,
			{ owner: OWNER },
			{ spec: { services: [{ name: "web" }], workers: [mailer] } },
		);

	it.each(["workers", "jobs"] as const)(
		"is not deleted while its %s belong to another deployment",
		async (kind) => {
			const account = holding(kind, OTHER_OWNER);
			const before = account.inventory();
			await expect(
				app.delete(APP_REQUEST, account.transport),
			).rejects.toMatchObject({
				code: "RESOLVER_OWNERSHIP_UNPROVEN",
				message: expect.stringContaining('"mailer"'),
			});
			expect(account.inventory()).toBe(before);
		},
	);

	it("is deleted with the workers of the same deployment", async () => {
		const account = holding("workers", OWNER);
		await app.delete(APP_REQUEST, account.transport);
		expect(account.records.get("apps")?.size).toBe(0);
	});

	it("does not overwrite another deployment's worker of the same name", async () => {
		const account = holding("workers", OTHER_OWNER);
		const before = account.inventory();
		await expect(
			app.reconcile(authoring({ name: "mailer" }), account.transport),
		).rejects.toMatchObject({
			code: "RESOLVER_OWNERSHIP_UNPROVEN",
			message: expect.stringContaining('"mailer"'),
		});
		expect(account.inventory()).toBe(before);
	});

	it("keeps the mark when it rewrites its own worker, so the worker stays removable", async () => {
		const account = holding("workers", OWNER);
		const request = authoring({ name: "mailer", instance_count: 2 });
		await expect(
			app.reconcile(request, account.transport),
		).resolves.toMatchObject({ action: "update" });
		await expect(
			app.reconcile(request, account.transport),
		).resolves.toMatchObject({ action: "adopt" });
		expect(specOf(account, "7").workers).toEqual([
			{ name: "mailer", instance_count: 2, envs: [ownerEnv(OWNER)] },
		]);
		await resolverFor(DIGITALOCEAN_APP_WORKER_PRODUCT_ID).delete(
			parseResolveRequest({
				ref: {
					slot: "service",
					productId: DIGITALOCEAN_APP_WORKER_PRODUCT_ID,
					logicalId: "mailer",
				},
				desired: { appName: "uploads" },
				credentialRef: "owner://DIGITALOCEAN_TOKEN",
				owner: OWNER,
			}),
			account.transport,
		);
		expect(specOf(account, "7").workers).toEqual([]);
	});

	it("refuses an owner mark authored on a worker", async () => {
		const account = fakeDigitalOcean();
		await expect(
			app.reconcile(
				authoring({ name: "mailer", envs: [ownerEnv(OTHER_OWNER)] }),
				account.transport,
			),
		).rejects.toMatchObject({ code: "RESOLVER_PRODUCT_UNSUPPORTED" });
		expect(account.records.get("apps")?.size).toBe(0);
	});
});

it("accepts the short mark a customer sets to hand a resource over", async () => {
	const account = fakeDigitalOcean();
	const request = requestFor(DIGITALOCEAN_DROPLET_PRODUCT_ID, { owner: OWNER });
	if (request.owner === undefined) throw new Error("the request has an owner");
	put(account, "droplets", {
		id: "7",
		name: "uploads",
		tags: [`hobo-owner:${resourceOwnerMark(request.owner)}`],
	});
	await expect(
		resolverFor(DIGITALOCEAN_DROPLET_PRODUCT_ID).reconcile(
			request,
			account.transport,
		),
	).resolves.toMatchObject({ physicalId: "7" });
});

it.each([
	["an unmarked app", []],
	["another deployment's app", [ownerEnv(OTHER_OWNER)]],
])("neither adds a worker to nor removes one from %s", async (_app, envs) => {
	const resolver = resolverFor(DIGITALOCEAN_APP_WORKER_PRODUCT_ID);
	const request = requestFor(DIGITALOCEAN_APP_WORKER_PRODUCT_ID, {
		owner: OWNER,
	});
	const mine = { name: "uploads", envs: [ownerEnv(OWNER)] };
	for (const [operation, workers] of [
		["reconcile", []],
		["delete", [mine]],
	] as const) {
		const account = fakeDigitalOcean();
		put(account, "apps", shopApp({ envs, workers }));
		const before = account.inventory();
		await expect(
			resolver[operation](request, account.transport),
		).rejects.toMatchObject({
			code: "RESOLVER_OWNERSHIP_UNPROVEN",
			message: expect.stringContaining('App Platform app "shop"'),
		});
		expect(account.inventory()).toBe(before);
	}
});
