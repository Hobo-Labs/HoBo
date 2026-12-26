import { parseResolveRequest, type ResolveRequest } from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import { NETLIFY_AUTHENTICATED_SITE_DEFINITION_ID } from "../src/definitions.js";
import {
	NETLIFY_STATIC_DEPLOY_PRODUCT_ID,
	netlifyResolverRegistry,
} from "../src/resolvers.js";
import { createFakeNetlify } from "./support/fake-netlify.js";
import { journal } from "./support/mutation-journal.js";

function request(
	productId: string = NETLIFY_AUTHENTICATED_SITE_DEFINITION_ID,
	desired: JsonObject = { name: "example", operationId: "create-one" },
): ResolveRequest {
	return parseResolveRequest({
		ref: { slot: "web", productId, logicalId: "example" },
		credentialRef: "hobo-secret://netlify/account",
		desired,
		owner: `sha256:${"a1".repeat(32)}`,
	});
}
function harness(options: Parameters<typeof createFakeNetlify>[0] = {}) {
	const fake = createFakeNetlify(options);
	const registry = netlifyResolverRegistry({
		accountId: "account",
		accountSlug: "team",
		resolveCredential: async () => "material",
		mutationJournal: journal(),
	});
	const resolver = (productId: string) => {
		const value = registry.get(productId);
		if (!value) throw new Error("missing resolver");
		return value;
	};
	return { ...fake, resolver };
}

describe("authenticated Netlify lifecycle", () => {
	it("creates, independently observes, keeps and deletes an account-scoped site", async () => {
		const h = harness(),
			r = h.resolver(NETLIFY_AUTHENTICATED_SITE_DEFINITION_ID),
			wanted = request();
		const created = await r.reconcile(wanted, h.transport);
		expect(created.outputs.ready).toBe(false);
		const known = {
			...wanted,
			ref: { ...wanted.ref, physicalId: created.physicalId },
		};
		expect((await r.reconcile(known, h.transport)).action).toBe("noop");
		expect(h.calls.filter((call) => call.method === "POST")).toHaveLength(1);
		await r.delete(known, h.transport);
		expect(await r.read?.(known, h.transport)).toBeUndefined();
	});
	it("uploads the approved file hashes and reports ready only after independent deployment readback", async () => {
		const h = harness();
		h.sites.set("site-1", {
			id: "site-1",
			name: "example",
			account_id: "account",
		});
		const wanted = request(NETLIFY_STATIC_DEPLOY_PRODUCT_ID, {
			siteId: "site-1",
			operationId: "deploy-one",
			files: { "/index.html": "hello" },
		});
		const r = h.resolver(NETLIFY_STATIC_DEPLOY_PRODUCT_ID),
			created = await r.reconcile(wanted, h.transport);
		expect(created.outputs.ready).toBe(true);
		expect(created.outputs.artifactDigest).toMatch(/^sha256:/);
		expect(created.outputs.servingEndpoint).toBe(
			"https://deploy-1.netlify.app",
		);
		expect((await r.reconcile(wanted, h.transport)).action).toBe("adopt");
		expect(h.calls.filter((call) => call.method === "POST")).toHaveLength(1);
		await r.delete(
			{ ...wanted, ref: { ...wanted.ref, physicalId: created.physicalId } },
			h.transport,
		);
		expect(h.deploys.size).toBe(0);
	});
	it("a lost deployment acknowledgement never permits a second POST", async () => {
		const h = harness({ lostDeployAck: true });
		h.sites.set("site-1", {
			id: "site-1",
			name: "example",
			account_id: "account",
		});
		const wanted = request(NETLIFY_STATIC_DEPLOY_PRODUCT_ID, {
				siteId: "site-1",
				operationId: "lost",
				files: { "/index.html": "hello" },
			}),
			r = h.resolver(NETLIFY_STATIC_DEPLOY_PRODUCT_ID);
		await expect(r.reconcile(wanted, h.transport)).rejects.toThrow(
			"response lost",
		);
		await r.reconcile(wanted, h.transport);
		expect(h.calls.filter((call) => call.method === "POST")).toHaveLength(1);
	});
	it("will not confuse deletion acknowledgement with observed absence", async () => {
		const h = harness({ deletionPending: true }),
			r = h.resolver(NETLIFY_AUTHENTICATED_SITE_DEFINITION_ID),
			wanted = request();
		const created = await r.reconcile(wanted, h.transport),
			known = {
				...wanted,
				ref: { ...wanted.ref, physicalId: created.physicalId },
			};
		await r.delete(known, h.transport);
		expect(await r.read?.(known, h.transport)).toBeDefined();
	});
	it("refuses a foreign owning account before adopting or uploading", async () => {
		const h = harness();
		h.sites.set("foreign", {
			id: "foreign",
			name: "example",
			account_id: "other",
		});
		await expect(
			h
				.resolver(NETLIFY_AUTHENTICATED_SITE_DEFINITION_ID)
				.reconcile(request(), h.transport),
		).rejects.toThrow("different owning account");
		expect(h.calls.every((call) => call.method === "GET")).toBe(true);
	});
	it("requires a durable journal before allocating a new site", async () => {
		const h = harness(),
			r = netlifyResolverRegistry({
				accountId: "account",
				accountSlug: "team",
				resolveCredential: async () => "material",
			}).get(NETLIFY_AUTHENTICATED_SITE_DEFINITION_ID);
		if (!r) throw new Error("missing resolver");
		await expect(r.reconcile(request(), h.transport)).rejects.toThrow(
			"durable mutation journal",
		);
		expect(h.calls.every((call) => call.method === "GET")).toBe(true);
	});
});

describe("Netlify account and credential proof before allocation", () => {
	it("requires account slug and account ID to identify the same native account before site POST", async () => {
		const resolver = netlifyResolverRegistry({
			accountId: "approved",
			accountSlug: "wrong-team",
			resolveCredential: async () => "material",
			mutationJournal: journal(),
		}).get(NETLIFY_AUTHENTICATED_SITE_DEFINITION_ID);
		if (!resolver) throw new Error("missing resolver");
		const calls: string[] = [];
		await expect(
			resolver.reconcile(request(), async (call) => {
				calls.push(call.method);
				return {
					status: 200,
					headers: {},
					body: new URL(call.url).pathname.endsWith("/accounts")
						? JSON.stringify([{ id: "foreign", slug: "wrong-team" }])
						: "[]",
				};
			}),
		).rejects.toThrow(/account slug/);
		expect(calls).toEqual(["GET", "GET"]);
	});
	it("refuses raw credential material before invoking a transport", async () => {
		const h = harness();
		await expect(
			h
				.resolver(NETLIFY_AUTHENTICATED_SITE_DEFINITION_ID)
				.reconcile(
					{ ...request(), credentialRef: "plaintext-token" },
					h.transport,
				),
		).rejects.toThrow(/credential|custody/);
		expect(h.calls).toHaveLength(0);
	});
	it.each([
		{ maxArtifactBytes: Number.POSITIVE_INFINITY },
		{ maxArtifactBytes: 0 },
		{ maxArtifactFiles: 100000 },
	])("refuses unbounded artifact policy %j", (limits) => {
		expect(() =>
			netlifyResolverRegistry({
				accountId: "account",
				accountSlug: "team",
				resolveCredential: async () => "material",
				...limits,
			}),
		).toThrow(/bounded artifact/);
	});
	it.each([
		"https://evil.example",
		"https://deploy-1.netlify.app.evil.example",
		"https://user:pass@deploy-1.netlify.app",
		"https://deploy-1.netlify.app/path?token=private",
	])(
		"refuses a foreign or non-root immutable serving endpoint %s",
		async (url) => {
			const h = harness(),
				site = await h
					.resolver(NETLIFY_AUTHENTICATED_SITE_DEFINITION_ID)
					.reconcile(request(), h.transport),
				deployRequest = request(NETLIFY_STATIC_DEPLOY_PRODUCT_ID, {
					siteId: site.physicalId,
					operationId: "endpoint-proof",
					files: { "/index.html": "approved" },
				}),
				r = h.resolver(NETLIFY_STATIC_DEPLOY_PRODUCT_ID),
				created = await r.reconcile(deployRequest, h.transport),
				native = h.deploys.get(created.physicalId);
			if (!native) throw new Error("missing deployment fixture");
			h.deploys.set(created.physicalId, { ...native, deploy_ssl_url: url });
			await expect(
				r.read?.(
					{
						...deployRequest,
						ref: { ...deployRequest.ref, physicalId: created.physicalId },
					},
					h.transport,
				),
			).rejects.toThrow(/hosting authority/);
		},
	);
});
