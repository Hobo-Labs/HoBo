import {
	type HttpTransport,
	parseResolveRequest,
	type ResolveRequest,
	resourceOwnerMark,
} from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import {
	describeResourceOwnership,
	type OwnershipIdentity,
} from "@hobo/testing-conformance/cloud";
import { describe, expect, it } from "vitest";
import { NETLIFY_AUTHENTICATED_SITE_DEFINITION_ID } from "../src/definitions.js";
import {
	NETLIFY_STATIC_DEPLOY_PRODUCT_ID,
	netlifyResolverRegistry,
} from "../src/resolvers.js";
import { createFakeNetlify } from "./support/fake-netlify.js";
import { journal } from "./support/mutation-journal.js";

const NAME = "storefront";
const OWNER = `sha256:${"a1".repeat(32)}`;
const OWNER_NAME = `hobo-${"a1".repeat(13)}`;
const APPROVED_SITE = "site-approved";
const FILES = { "/index.html": "approved bytes" };

type Fake = ReturnType<typeof createFakeNetlify>;

interface OwnedProduct {
	readonly desired: JsonObject;
	readonly approved?: (fake: Fake) => void;
	readonly foreign: (fake: Fake) => void | Promise<void>;
}

const PRODUCTS: ReadonlyMap<string, OwnedProduct> = new Map<
	string,
	OwnedProduct
>([
	[
		NETLIFY_AUTHENTICATED_SITE_DEFINITION_ID,
		{
			desired: { name: NAME, files: FILES },
			foreign: ({ sites }) =>
				void sites.set("site-theirs", {
					id: "site-theirs",
					name: NAME,
					account_id: "account",
				}),
		},
	],
	[
		NETLIFY_STATIC_DEPLOY_PRODUCT_ID,
		{
			desired: { siteId: APPROVED_SITE, files: FILES },
			approved: ({ sites }) =>
				void sites.set(APPROVED_SITE, {
					id: APPROVED_SITE,
					name: "approved",
					account_id: "account",
				}),
			foreign: async ({ transport }) => {
				await registry
					.get(NETLIFY_STATIC_DEPLOY_PRODUCT_ID)
					?.reconcile(
						requestFor(NETLIFY_STATIC_DEPLOY_PRODUCT_ID, {}),
						transport,
					);
			},
		},
	],
]);

let mutations = journal();
const registry = netlifyResolverRegistry({
	accountId: "account",
	accountSlug: "team",
	resolveCredential: async () => "material",
	mutationJournal: {
		persistence: "durable-cas",
		claim: (mutation) => mutations.claim(mutation),
		acknowledge: (id, digest) => mutations.acknowledge(id, digest),
		uncertain: (id, digest) => mutations.uncertain(id, digest),
	},
});

function requestFor(
	productId: string,
	identity: Partial<OwnershipIdentity>,
	desired: JsonObject = {},
): ResolveRequest {
	return parseResolveRequest({
		ref: {
			slot: "web",
			productId,
			logicalId: NAME,
			...(identity.physicalId === undefined
				? undefined
				: { physicalId: identity.physicalId }),
		},
		credentialRef: "hobo-secret://netlify/account",
		desired: {
			...PRODUCTS.get(productId)?.desired,
			operationId: "operation-1",
			...desired,
		},
		...(identity.owner === undefined ? undefined : { owner: identity.owner }),
	});
}

function world(productId: string) {
	const product = PRODUCTS.get(productId);
	const resolver = registry.get(productId);
	if (product === undefined || resolver === undefined)
		throw new Error(`no ownership world for ${productId}`);
	mutations = journal();
	const fake = createFakeNetlify();
	product.approved?.(fake);
	return { product, resolver, fake };
}

describeResourceOwnership("netlify", {
	registry,
	world: (productId) => {
		const { product, fake } = world(productId);
		return {
			proof: "recorded-id",
			transport: fake.transport,
			request: (identity) => requestFor(productId, identity),
			seedForeign: () => product.foreign(fake),
			inventory: () =>
				JSON.stringify([[...fake.sites.values()], [...fake.deploys.values()]]),
		};
	},
});

describe("reading a resource HoBo did not create", () => {
	it.each([...PRODUCTS.keys()])(
		"%s refuses it to an owner and shows it to an observer",
		async (id) => {
			const { product, resolver, fake } = world(id);
			await product.foreign(fake);
			await expect(
				resolver.read?.(requestFor(id, { owner: OWNER }), fake.transport),
			).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
			await expect(
				resolver.read?.(requestFor(id, {}), fake.transport),
			).resolves.toBeDefined();
		},
	);
});

describe("a site name that carries the owner's mark", () => {
	it("lets a retry finish a create whose answer was lost", async () => {
		const id = NETLIFY_AUTHENTICATED_SITE_DEFINITION_ID;
		const { resolver, fake } = world(id);
		const request = requestFor(id, { owner: OWNER }, { name: OWNER_NAME });
		await expect(
			resolver.reconcile(request, async (call) => {
				const response = await fake.transport(call);
				if (call.method === "POST") throw new Error("response lost");
				return response;
			}),
		).rejects.toThrow("response lost");
		const recovered = await resolver.reconcile(request, fake.transport);
		expect(recovered.action).toBe("adopt");
		expect(recovered.outputs.ready).toBe(true);
		expect(fake.sites.size).toBe(1);
	});
});

function losingResponse(
	transport: HttpTransport,
	loses: (call: Parameters<HttpTransport>[0], position: number) => boolean,
) {
	let position = 0;
	let lost = false;
	const losing: HttpTransport = async (call) => {
		const response = await transport(call);
		position += 1;
		if (!lost && loses(call, position)) {
			lost = true;
			throw new Error("response lost");
		}
		return response;
	};
	return { transport: losing, lost: () => lost };
}

const isSiteCreate = ({ method, url }: Parameters<HttpTransport>[0]) =>
	method === "POST" && new URL(url).pathname.endsWith("/team/sites");
const isDeployCreate = ({ method, url }: Parameters<HttpTransport>[0]) =>
	method === "POST" && new URL(url).pathname.endsWith("/deploys");

describe("a site whose first deploy was interrupted", () => {
	const id = NETLIFY_AUTHENTICATED_SITE_DEFINITION_ID;

	async function interruptedAfterCreate(step: number) {
		const { resolver, fake } = world(id);
		let created = 0;
		const losing = losingResponse(fake.transport, (call, position) => {
			if (isSiteCreate(call)) created = position;
			return created > 0 && position === created + step;
		});
		const outcome = await resolver.reconcile(
			requestFor(id, { owner: OWNER }),
			losing.transport,
		);
		return { resolver, fake, outcome, lost: losing.lost() };
	}

	it("keeps the site id for every response lost after the create, and a retry finishes it", async () => {
		let step = 1;
		for (; ; step += 1) {
			const { resolver, fake, outcome, lost } =
				await interruptedAfterCreate(step);
			if (!lost) break;
			expect(outcome, `response ${step}`).toMatchObject({
				action: "create",
				physicalId: "site-1",
				outputs: { ready: false },
				diagnostics: [expect.stringContaining("site-1")],
			});
			const retried = await resolver.reconcile(
				requestFor(id, { owner: OWNER, physicalId: outcome.physicalId }),
				fake.transport,
			);
			expect(retried.outputs.ready, `response ${step}`).toBe(true);
			expect([fake.sites.size, fake.deploys.size]).toEqual([1, 1]);
		}
		expect(step).toBeGreaterThan(5);
	});
});

describe("the owner mark in a deploy title", () => {
	const id = NETLIFY_STATIC_DEPLOY_PRODUCT_ID;
	const otherOwner = `sha256:${"b2".repeat(32)}`;

	it("finds the deploy again after its create response was lost", async () => {
		const { resolver, fake } = world(id);
		const request = requestFor(id, { owner: OWNER });
		await expect(
			resolver.reconcile(
				request,
				losingResponse(fake.transport, isDeployCreate).transport,
			),
		).rejects.toThrow("response lost");
		await expect(
			resolver.reconcile(request, fake.transport),
		).resolves.toMatchObject({ action: "adopt", outputs: { ready: true } });
		expect(fake.deploys.size).toBe(1);
	});

	it("is read from the answer to the create, so a deploy marked for someone else gets no files", async () => {
		const { resolver, fake } = world(id);
		const theirs = requestFor(id, { owner: otherOwner }).owner;
		if (theirs === undefined) throw new Error("owner fixture is missing");
		await expect(
			resolver.reconcile(requestFor(id, { owner: OWNER }), async (call) => {
				const response = await fake.transport(call);
				if (!isDeployCreate(call)) return response;
				return {
					...response,
					body: response.body.replace(
						/hobo-owner=\w+/u,
						`hobo-owner=${resourceOwnerMark(theirs)}`,
					),
				};
			}),
		).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
		expect(fake.calls.some(({ method }) => method === "PUT")).toBe(false);
	});

	it("is required to resume an upload or take over a finished deploy without a recorded id", async () => {
		const { resolver, fake } = world(id);
		const anonymous = requestFor(id, {});
		await expect(
			resolver.reconcile(
				anonymous,
				losingResponse(fake.transport, isDeployCreate).transport,
			),
		).rejects.toThrow("response lost");
		await expect(
			resolver.reconcile(anonymous, fake.transport),
		).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
		expect(fake.calls.some(({ method }) => method === "PUT")).toBe(false);
		await resolver.reconcile(
			requestFor(id, { physicalId: "deploy-1" }),
			fake.transport,
		);
		await expect(
			resolver.reconcile(anonymous, fake.transport),
		).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
	});
});
