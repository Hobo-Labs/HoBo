import {
	type HttpTransport,
	parseResolveRequest,
	type ResolveRequest,
	type ResourceResolver,
	resourceOwnerNameMark,
} from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import { describeResourceOwnership } from "@hobo/testing-conformance/cloud";
import { describe, expect, it } from "vitest";
import {
	HOSTINGER_DNS_ZONE_PRODUCT_ID,
	HOSTINGER_MYSQL_PRODUCT_ID,
	HOSTINGER_STATIC_SITE_PRODUCT_ID,
	HOSTINGER_VPS_PRODUCT_ID,
	HOSTINGER_WEB_HOSTING_PRODUCT_ID,
	hostingerResolverRegistry,
} from "../src/index.js";
import {
	type FakeHostinger,
	fakeHostinger,
	fakeMachine,
} from "./support/fake-hostinger.js";

const OWNER = `sha256:${"e".repeat(64)}`;
const NAME = "example.com";
const CUSTOMER_ZONE = [
	{ name: "@", type: "MX", ttl: 300, records: [{ content: "10 mail." }] },
];
const AUTHORED_ZONE = [
	{ name: "@", type: "A", ttl: 300, records: [{ content: "203.0.113.9" }] },
];

const registry = hostingerResolverRegistry({
	resolveCredential: async () => "fake-token",
	resolveDatabasePassword: async () => "fake-password",
});

function resolverFor(productId: string): ResourceResolver {
	const resolver = registry.get(productId);
	if (resolver === undefined) throw new Error(`no resolver for ${productId}`);
	return resolver;
}

interface OwnedProduct {
	readonly proof: "recorded-id" | "never-mutates";
	readonly desired: JsonObject;
	readonly seed: (account: FakeHostinger) => void;
}

const site: OwnedProduct = {
	proof: "recorded-id",
	desired: { orderId: 7 },
	seed: ({ websites }) =>
		websites.set(NAME, { domain: NAME, is_enabled: true }),
};

const PRODUCTS: ReadonlyMap<string, OwnedProduct> = new Map([
	[HOSTINGER_WEB_HOSTING_PRODUCT_ID, site],
	[HOSTINGER_STATIC_SITE_PRODUCT_ID, site],
	[
		HOSTINGER_MYSQL_PRODUCT_ID,
		{
			proof: "recorded-id",
			desired: {
				hostingAccount: "u123456",
				databaseUser: "app",
				websiteDomain: NAME,
			},
			seed: ({ databases }) =>
				databases.set(`u123456/u123456_${NAME}`, { name: `u123456_${NAME}` }),
		},
	],
	[
		HOSTINGER_DNS_ZONE_PRODUCT_ID,
		{
			proof: "never-mutates",
			desired: { records: AUTHORED_ZONE },
			seed: ({ zones }) => zones.set(NAME, CUSTOMER_ZONE),
		},
	],
	[
		HOSTINGER_VPS_PRODUCT_ID,
		{
			proof: "never-mutates",
			desired: { virtualMachineId: "7", publicKeyId: 3 },
			seed: ({ machines }) =>
				machines.set("7", fakeMachine(7, NAME, "running")),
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
	name = NAME,
	desired: JsonObject = {},
): ResolveRequest {
	const { owner, physicalId } = identity;
	return parseResolveRequest({
		ref: {
			slot: "service",
			productId,
			logicalId: name,
			...(physicalId !== undefined && { physicalId }),
		},
		desired: { ...productFor(productId).desired, ...desired },
		credentialRef: "owner://HOSTINGER_API_TOKEN",
		...(owner !== undefined && { owner }),
	});
}

describeResourceOwnership("Hostinger", {
	registry,
	world: (productId) => {
		const product = productFor(productId);
		const account = fakeHostinger();
		return {
			proof: product.proof,
			transport: account.transport,
			request: (identity) => requestFor(productId, identity),
			seedForeign: () => product.seed(account),
			inventory: account.inventory,
		};
	},
});

it.each([
	HOSTINGER_WEB_HOSTING_PRODUCT_ID,
	HOSTINGER_STATIC_SITE_PRODUCT_ID,
	HOSTINGER_MYSQL_PRODUCT_ID,
])(
	"never recreates %s if the pinned resource disappears after the first read",
	async (productId) => {
		const account = fakeHostinger();
		const resolver = resolverFor(productId);
		const { physicalId } = await resolver.reconcile(
			requestFor(productId, { owner: OWNER }),
			account.transport,
		);
		const methods: string[] = [];
		const disappearing: HttpTransport = (request) => {
			if (methods.length === 1) {
				if (productId === HOSTINGER_MYSQL_PRODUCT_ID)
					account.databases.delete(physicalId);
				else account.websites.delete(physicalId);
			}
			methods.push(request.method);
			return account.transport(request);
		};
		await expect(
			resolver.reconcile(
				requestFor(productId, { owner: OWNER, physicalId }),
				disappearing,
			),
		).rejects.toMatchObject({ code: "RESOLVER_PROVIDER_REJECTED" });
		expect(methods).toEqual(["GET", "GET"]);
	},
);

it("does not try the desired VPS when the recorded machine disappears", async () => {
	const account = fakeHostinger();
	const request = requestFor(HOSTINGER_VPS_PRODUCT_ID, {
		owner: OWNER,
		physicalId: "8",
	});
	if (request.owner === undefined) throw new Error("the request has an owner");
	const hostname = `hobo-${resourceOwnerNameMark(request.owner)}`;
	account.machines.set("7", fakeMachine(7, hostname, "running"));
	account.machines.set("8", fakeMachine(8, NAME, "running"));
	const calls: string[] = [];
	const disappearing: HttpTransport = (call) => {
		if (calls.length === 1) account.machines.delete("8");
		calls.push(`${call.method} ${new URL(call.url).pathname}`);
		return account.transport(call);
	};
	await expect(
		resolverFor(HOSTINGER_VPS_PRODUCT_ID).reconcile(request, disappearing),
	).rejects.toMatchObject({ code: "RESOLVER_PROVIDER_REJECTED" });
	const probe = "GET /api/vps/v1/virtual-machines/8";
	expect(calls).toEqual([probe, probe]);
	expect(account.machines.get("7")?.hostname).toBe(hostname);
});

describe("a resource HoBo has no record of", () => {
	it.each([...PRODUCTS.keys()])(
		"%s is refused to a deployment and shown to an observer",
		async (productId) => {
			const account = fakeHostinger();
			productFor(productId).seed(account);
			const resolver = resolverFor(productId);
			const owned = requestFor(productId, { owner: OWNER });
			for (const operation of ["read", "reconcile", "delete"] as const)
				await expect(
					resolver[operation]?.(owned, account.transport),
				).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
			await expect(
				resolver.read?.(requestFor(productId, {}), account.transport),
			).resolves.toMatchObject({ action: "adopt" });
		},
	);
});

it("checks imports against the database name on the hosting account", async () => {
	const account = fakeHostinger();
	const resolver = resolverFor(HOSTINGER_MYSQL_PRODUCT_ID);
	const id = "u123456/u123456_app";
	account.databases.set(id, { name: "u123456_app" });
	const request = requestFor(
		HOSTINGER_MYSQL_PRODUCT_ID,
		{ owner: OWNER },
		"app",
	);
	const short = parseResolveRequest({ ...request, imports: ["app"] });
	for (const operation of ["read", "reconcile", "delete"] as const)
		await expect(
			resolver[operation]?.(short, account.transport),
		).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
	expect(account.databases.has(id)).toBe(true);
	const imported = parseResolveRequest({
		...request,
		imports: ["u123456_app"],
	});
	await expect(
		resolver.reconcile(imported, account.transport),
	).resolves.toMatchObject({ physicalId: id });
	await resolver.delete(imported, account.transport);
	expect(account.databases.has(id)).toBe(false);
});

it("leaves a customer's database in another account alone when the account changes", async () => {
	const account = fakeHostinger();
	const resolver = resolverFor(HOSTINGER_MYSQL_PRODUCT_ID);
	const { physicalId } = await resolver.reconcile(
		requestFor(HOSTINGER_MYSQL_PRODUCT_ID, { owner: OWNER }),
		account.transport,
	);
	account.databases.set(`u654321/u654321_${NAME}`, {
		name: `u654321_${NAME}`,
	});
	const before = account.inventory();
	const moved = requestFor(
		HOSTINGER_MYSQL_PRODUCT_ID,
		{ owner: OWNER, physicalId },
		NAME,
		{ hostingAccount: "u654321" },
	);
	for (const operation of ["reconcile", "delete"] as const)
		await expect(
			resolver[operation](moved, account.transport),
		).rejects.toMatchObject({
			code: "RESOLVER_PRODUCT_UNSUPPORTED",
			message: expect.stringContaining(`"u123456/u123456_${NAME}"`),
		});
	expect(account.inventory()).toBe(before);
});

describe("resources a customer bought and a deployment recorded", () => {
	it("replaces and deletes only the authored record sets of the recorded zone", async () => {
		const account = fakeHostinger();
		account.zones.set(NAME, CUSTOMER_ZONE);
		const resolver = resolverFor(HOSTINGER_DNS_ZONE_PRODUCT_ID);
		const request = requestFor(HOSTINGER_DNS_ZONE_PRODUCT_ID, {
			owner: OWNER,
			physicalId: NAME,
		});
		await expect(
			resolver.reconcile(request, account.transport),
		).resolves.toMatchObject({ action: "update" });
		expect(account.zones.get(NAME)).toEqual([
			...CUSTOMER_ZONE,
			...AUTHORED_ZONE,
		]);
		await expect(
			resolver.reconcile(request, account.transport),
		).resolves.toMatchObject({ action: "noop" });
		await resolver.delete(request, account.transport);
		expect(account.zones.get(NAME)).toEqual(CUSTOMER_ZONE);
		await expect(
			resolver.delete(request, account.transport),
		).resolves.toBeUndefined();
	});

	it("preserves the case of a CAA reporting URL", async () => {
		const account = fakeHostinger();
		const zone = (path: string) => [
			{
				name: "@",
				type: "CAA",
				records: [{ content: `0 iodef "https://example.com/${path}"` }],
			},
		];
		account.zones.set(NAME, zone("Report"));
		const resolver = resolverFor(HOSTINGER_DNS_ZONE_PRODUCT_ID);
		const request = requestFor(
			HOSTINGER_DNS_ZONE_PRODUCT_ID,
			{ owner: OWNER, physicalId: NAME },
			NAME,
			{ records: zone("report") },
		);
		await expect(
			resolver.reconcile(request, account.transport),
		).resolves.toMatchObject({ action: "update" });
		expect(account.zones.get(NAME)).toEqual(zone("report"));
		await expect(
			resolver.reconcile(request, account.transport),
		).resolves.toMatchObject({ action: "noop" });
	});

	it("sets up the recorded machine once", async () => {
		const account = fakeHostinger();
		account.machines.set("7", fakeMachine(7, "srv7", "initial"));
		const resolver = resolverFor(HOSTINGER_VPS_PRODUCT_ID);
		const request = requestFor(HOSTINGER_VPS_PRODUCT_ID, {
			owner: OWNER,
			physicalId: "7",
		});
		await expect(
			resolver.reconcile(request, account.transport),
		).resolves.toMatchObject({ action: "create" });
		await expect(
			resolver.reconcile(request, account.transport),
		).resolves.toMatchObject({ action: "noop" });
	});

	it("takes over a machine the customer gave the deployment's generated name", async () => {
		const account = fakeHostinger();
		const { owner } = requestFor(HOSTINGER_VPS_PRODUCT_ID, { owner: OWNER });
		if (owner === undefined) throw new Error("the request has an owner");
		const hostname = `hobo-${resourceOwnerNameMark(owner)}`;
		account.machines.set("8", fakeMachine(8, hostname, "running"));
		await expect(
			resolverFor(HOSTINGER_VPS_PRODUCT_ID).reconcile(
				requestFor(HOSTINGER_VPS_PRODUCT_ID, { owner }, hostname),
				account.transport,
			),
		).resolves.toMatchObject({ action: "adopt", physicalId: "8" });
	});
});
