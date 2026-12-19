/**
 * "I could not read the answer" must never mean "the record is not there".
 *
 * Both DNS providers used to collapse those. `findRecord` returning `null` is
 * licence to create, so an unread lookup duplicates a record on every retry;
 * `list` returning `[]` reports an empty zone. Cloudflare's cases came out of
 * the pact chaos matrix; Route53's came from reading it for the same shape.
 */
import type { ChaosInjection } from "@hobo/testing-core";
import { describe, expect, it } from "vitest";

import { createCloudflareDnsProvider } from "../../src/dns/cloudflare-provider.js";
import { createRoute53DnsProvider } from "../../src/dns/route53-provider.js";
import { checkedReplays, loadPact } from "../support/pact-world.js";

// SAFETY: assertion required at this I/O or test boundary.
const TENANT = "acme" as never;
const CLOUDFLARE_ZONE = "example.test";
const ROUTE53_ZONE = "example.com";
const RECORD = {
	name: "app.example.test",
	type: "A",
	content: "203.0.113.10",
	gatewayTarget: true,
} as const;

const cloudflareApi = checkedReplays(loadPact("cloudflare-dns-api.pact.json"));
const route53Api = checkedReplays(loadPact("route53-dns-api.pact.json"));

function cloudflare(...faults: ChaosInjection[]) {
	return createCloudflareDnsProvider({
		apiToken: "test-token",
		zoneId: "zone-new",
		apiBase: "https://api.cloudflare.com/client/v4",
		fetchImpl: cloudflareApi(faults).fetchImpl,
	});
}

function route53(
	hostedZoneId: "Z123" | "ZEMPTY",
	offlineCache: boolean,
	...faults: ChaosInjection[]
) {
	return createRoute53DnsProvider({
		accessKeyId: "AKIAEXAMPLE",
		secretAccessKey: "secret",
		hostedZoneId,
		allowUnsigned: true,
		offlineCache,
		fetchImpl: route53Api(faults).fetchImpl,
	});
}

describe("cloudflare refuses to infer absence from an answer it did not get", () => {
	// `upsert` looks before it writes, so each of these is a lookup the driver
	// could not read — and each used to end in a create.
	it.each([
		["a 5xx", "server-error", /failed \(500\)/],
		// 429 is the nastiest: the provider working correctly under load, which
		// is exactly when a retry loop is running and duplicating costs most.
		["a 429", "rate-limited", /failed \(429\)/],
		["a truncated 200", "truncated-body", /unreadable response/],
		["a non-JSON 200", "malformed-body", /unreadable response/],
	] as const)(
		"does not create after %s lookup",
		async (_label, fault, expected) => {
			await expect(
				cloudflare({ at: 0, fault }).upsert(TENANT, CLOUDFLARE_ZONE, RECORD),
			).rejects.toThrow(expected);
		},
	);

	it("does not report an unreadable 200 as an empty zone", async () => {
		await expect(
			cloudflare({ at: 0, fault: "malformed-body" }).list(
				TENANT,
				CLOUDFLARE_ZONE,
			),
		).rejects.toThrow(
			/refusing to report an unreadable response as an empty zone/,
		);
	});

	it("still reports a genuinely empty result as empty", async () => {
		// The other half: a guard that refused everything would also be wrong.
		// `result: []` is the provider saying "there are none".
		await expect(cloudflare().list(TENANT, CLOUDFLARE_ZONE)).resolves.toEqual(
			[],
		);
	});
});

describe("route53 refuses to infer an empty zone from a truncated body", () => {
	// Quieter than the JSON version: `res.text()` has no parse step, so a body
	// cut off mid-stream is a valid string with no complete record block in it.
	it.each([
		["truncated mid-record", false],
		// The offline mirror is for *network* failures. This request reached
		// Route53 and came back, so the mirror would present stale state as current.
		["truncated, with the offline mirror on", true],
	])("rejects a list response %s", async (_label, offlineCache) => {
		await expect(
			route53("Z123", offlineCache, { at: 0, fault: "truncated-body" }).list(
				TENANT,
				ROUTE53_ZONE,
			),
		).rejects.toThrow(/refusing to report a truncated body as an empty zone/);
	});

	it("still parses a complete response", async () => {
		const listed = await route53("Z123", false).list(TENANT, ROUTE53_ZONE);
		expect(listed).toEqual([
			{
				name: "web.example.com",
				type: "CNAME",
				content: "funnel.ts.net",
				ttl: 300,
				gatewayTarget: true,
			},
		]);
	});

	it("still reports a complete but empty response as empty", async () => {
		await expect(
			route53("ZEMPTY", false).list(TENANT, ROUTE53_ZONE),
		).resolves.toEqual([]);
	});
});
