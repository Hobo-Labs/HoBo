import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { HttpTransport, ResolveRequest } from "@hobo/core";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import {
	CLOUDFLARE_R2_PRODUCT_ID,
	cloudflareResolvers,
	createCloudflareProvider,
} from "../src/index.js";

const RESOLVERS_PACT_PATH = fileURLToPath(
	new URL(
		"../contracts/provider-cloudflare-resolvers.pact.json",
		import.meta.url,
	),
);
const RESOLVERS_PACT = parsePactDocument(
	JSON.parse(readFileSync(RESOLVERS_PACT_PATH, "utf8")),
	RESOLVERS_PACT_PATH,
);

const worlds: PactWorld[] = [];
afterEach(() => {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
});

function bucketWorld(): PactWorld {
	const bucket = "GET /client/v4/accounts/acct-1234/r2/buckets/app-primary";
	const world = pactBackedTransport(RESOLVERS_PACT, {
		lifecycle: {
			initial: "present",
			created: "present",
			creates: [],
			answers: { present: { [bucket]: "r2: get a bucket" } },
			transitions: {},
		},
	});
	worlds.push(world);
	return world;
}

const request: ResolveRequest = {
	ref: {
		slot: "bucket",
		productId: CLOUDFLARE_R2_PRODUCT_ID,
		logicalId: "app-primary",
	},
	desired: {},
	credentialRef: "owner://CLOUDFLARE_API_TOKEN",
};
function resolver() {
	const value = cloudflareResolvers({
		accountId: "acct-1234",
		resolveCredential: async () => "scoped-material",
	}).find((candidate) => candidate.productId === CLOUDFLARE_R2_PRODUCT_ID);
	if (!value) throw new Error("R2 resolver not registered");
	return value;
}

describe("Cloudflare production resolver boundary", () => {
	it("reads a documented bucket through its own guard", async () => {
		const world = bucketWorld();
		const found = await resolver().read?.(request, world.transport);
		expect(found?.physicalId).toBe("acct-1234/app-primary");
		expect(world.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
			"GET /client/v4/accounts/acct-1234/r2/buckets/app-primary",
		]);
	});
	it("applies its response/redirect guard even when called without an outer guard", async () => {
		const redirecting: HttpTransport = async () => ({
			status: 302,
			headers: { location: "https://attacker.test" },
			body: "",
		});
		await expect(resolver().read?.(request, redirecting)).rejects.toMatchObject(
			{
				code: "TRANSPORT_REDIRECT_REFUSED",
			},
		);
	});
	it("refuses an oversized provider response at the resolver boundary", async () => {
		const oversized: HttpTransport = async () => ({
			status: 200,
			headers: {},
			body: "x".repeat(524289),
		});
		await expect(resolver().read?.(request, oversized)).rejects.toMatchObject({
			code: "TRANSPORT_BODY_TOO_LARGE",
		});
	});
	it("parses incoming records before any provider call", async () => {
		const world = bucketWorld();
		await expect(
			resolver().read?.(
				{ ...request, desired: { apiToken: "must-never-reach-the-provider" } },
				world.transport,
			),
		).rejects.toThrow();
		expect(world.calls).toHaveLength(0);
	});
	it("does not treat static zero hints as verified zero-cost hosting", () => {
		for (const capability of createCloudflareProvider().capabilities)
			expect(
				capability.estimateCost({ port: capability.port }).pricingStatus,
			).toBe("unknown");
	});
});
