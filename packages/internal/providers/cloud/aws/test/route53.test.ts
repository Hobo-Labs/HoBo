import { parseTenantId } from "@hobo/core";
import { describe, expect, it } from "vitest";
import {
	createRoute53DnsProvider,
	parseListResourceRecordSets,
} from "../src/route53.js";

const tenant = parseTenantId("acme");
const zone = "example.test";
const options = {
	accessKeyId: "fixture",
	secretAccessKey: "fixture",
	allowUnsigned: true,
	hostedZoneId: "ZEXAMPLE",
	offlineCache: true,
};

describe("Route53 offline recovery follows the failure boundary", () => {
	it("preserves HTTP status even when the response detail contains (0)", async () => {
		const provider = createRoute53DnsProvider({
			...options,
			fetchImpl: async () => new Response("Denied (0)", { status: 403 }),
		});
		await expect(provider.list(tenant, zone)).rejects.toMatchObject({
			code: "ROUTE53_HTTP_FAILURE",
			status: 403,
		});
	});

	it("propagates signing and response stream failures", async () => {
		const failure = new Error("unavailable");
		const unsigned = createRoute53DnsProvider({
			...options,
			signRequest: async () => {
				throw failure;
			},
			fetchImpl: async () => new Response(),
		});
		await expect(unsigned.list(tenant, zone)).rejects.toBe(failure);

		const interrupted = createRoute53DnsProvider({
			...options,
			fetchImpl: async () =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.error(failure);
						},
					}),
				),
		});
		await expect(interrupted.list(tenant, zone)).rejects.toBe(failure);
	});

	it("recovers a transport failure even if its text resembles an HTTP error", async () => {
		const provider = createRoute53DnsProvider({
			...options,
			fetchImpl: async () => {
				throw new Error("connection failed (123)");
			},
		});
		await expect(provider.list(tenant, zone)).resolves.toEqual([]);
	});
});

describe("Route53 TXT values are DNS character-strings", () => {
	function recordingProvider(listBody = "") {
		const bodies: string[] = [];
		const provider = createRoute53DnsProvider({
			...options,
			offlineCache: false,
			fetchImpl: async (_url, init) => {
				if (init?.body !== undefined) bodies.push(String(init.body));
				return new Response(listBody, { status: 200 });
			},
		});
		return { provider, bodies };
	}

	const sentValue = (body: string | undefined) =>
		/<Value>([^<]*)<\/Value>/.exec(body ?? "")?.[1];

	it("quotes a TXT value, which Route53 rejects unquoted", async () => {
		const { provider, bodies } = recordingProvider();
		await provider.upsert(tenant, zone, {
			name: "_hobo",
			type: "TXT",
			content: 'v=hobo1 note="a\\b"',
		});
		expect(sentValue(bodies[0])).toBe(
			"&quot;v=hobo1 note=\\&quot;a\\\\b\\&quot;&quot;",
		);
	});

	it("splits a TXT value longer than one 255-character string", async () => {
		const { provider, bodies } = recordingProvider();
		await provider.upsert(tenant, zone, {
			name: "_hobo",
			type: "TXT",
			content: "x".repeat(300),
		});
		expect(sentValue(bodies[0])).toBe(
			`&quot;${"x".repeat(255)}&quot; &quot;${"x".repeat(45)}&quot;`,
		);
	});

	it("reads quoted, split and escaped TXT strings back as their content", () => {
		const listed = parseListResourceRecordSets(
			'<ListResourceRecordSetsResponse><ResourceRecordSets><ResourceRecordSet><Name>_hobo.example.test.</Name><Type>TXT</Type><TTL>300</TTL><ResourceRecords><ResourceRecord><Value>"v=hobo1 &amp; \\"q\\"" "\\052tail"</Value></ResourceRecord></ResourceRecords></ResourceRecordSet></ResourceRecordSets></ListResourceRecordSetsResponse>',
		);
		expect(listed).toEqual([
			{
				name: "_hobo.example.test",
				type: "TXT",
				content: 'v=hobo1 & "q"*tail',
				ttl: 300,
				gatewayTarget: false,
			},
		]);
	});

	it("deletes a listed TXT record with the exact value Route53 returned", async () => {
		const returned = "&quot;v=hobo1 tenant=acme&quot;";
		const { provider, bodies } = recordingProvider(
			`<ListResourceRecordSetsResponse><ResourceRecordSets><ResourceRecordSet><Name>_hobo.example.test.</Name><Type>TXT</Type><TTL>300</TTL><ResourceRecords><ResourceRecord><Value>${returned}</Value></ResourceRecord></ResourceRecords></ResourceRecordSet></ResourceRecordSets></ListResourceRecordSetsResponse>`,
		);
		await provider.remove(tenant, zone, "_hobo.example.test", "TXT");
		expect(sentValue(bodies[0])).toBe(returned);
	});
});
