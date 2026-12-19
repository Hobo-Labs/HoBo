import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SecretValue } from "@hobo/manifest-bindings";
import { parseSecretRef } from "@hobo/secrets-locators";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import { createNetlifyClient } from "../src/client.js";
import { createNetlifyProvider } from "../src/provider.js";
import {
	createFetchTransport,
	type NetlifyTransport,
} from "../src/transport.js";

const API_TRANSPORT_PACT_PATH = fileURLToPath(
	new URL(
		"../contracts/provider-netlify-api-transport.pact.json",
		import.meta.url,
	),
);
const API_TRANSPORT_PACT = parsePactDocument(
	JSON.parse(readFileSync(API_TRANSPORT_PACT_PATH, "utf8")),
	API_TRANSPORT_PACT_PATH,
);

const worlds: PactWorld[] = [];
afterEach(() => {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
});

const tokenRef = parseSecretRef("hobo-secret://netlify/account");

function client(transport: NetlifyTransport) {
	return createNetlifyClient({
		transport,
		resolver: {
			resolve: async (ref) => new SecretValue(ref, "<redacted-claiming-token>"),
		},
	});
}

describe("Netlify production boundary", () => {
	it("does not treat static zero hints as verified zero-cost hosting", () => {
		for (const capability of createNetlifyProvider().capabilities)
			expect(
				capability.estimateCost({ port: capability.port }).pricingStatus,
			).toBe("unknown");
	});
	it("accepts the recorded response for the site it asked for", async () => {
		const world = pactBackedTransport(API_TRANSPORT_PACT);
		worlds.push(world);
		const site = await client({ request: world.transport }).readSite({
			siteId: "site-claimed-demo",
			tokenRef,
		});
		expect(site).toMatchObject({
			id: "site-claimed-demo",
			accountId: "team-claiming",
		});
	});
	it("rejects a response for a different site before reporting access or ownership", async () => {
		const foreign = client({
			request: async () => ({
				status: 200,
				headers: {},
				body: JSON.stringify({ id: "foreign", account_id: "account" }),
			}),
		});
		await expect(
			foreign.readSite({ siteId: "expected", tokenRef }),
		).rejects.toThrow(/different site/);
		await expect(
			foreign.probeSiteAccess({ siteId: "expected", tokenRef }),
		).rejects.toThrow(/different site/);
	});
	it("bounds a stalled body and keeps its mutation outcome ambiguous", async () => {
		let cancelled = false;
		const transport = createFetchTransport({
			fetchImpl: async () =>
				new Response(
					new ReadableStream({
						cancel() {
							cancelled = true;
						},
					}),
				),
		});
		await expect(
			transport.request({
				method: "POST",
				url: "https://api.netlify.com/api/v1/sites",
				headers: {},
				timeoutMs: 5,
				maxResponseBytes: 32,
			}),
		).rejects.toMatchObject({ code: "PROVIDER_OPERATION_AMBIGUOUS" });
		expect(cancelled).toBe(true);
	});
});
