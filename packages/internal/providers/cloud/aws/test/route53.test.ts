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

describe("Route53 listing follows every page of a truncated zone", () => {
	const set = (name: string, value: string) =>
		`<ResourceRecordSet><Name>${name}.</Name><Type>CNAME</Type><TTL>300</TTL><ResourceRecords><ResourceRecord><Value>${value}.</Value></ResourceRecord></ResourceRecords></ResourceRecordSet>`;
	const page = (sets: string, tail: string) =>
		`<?xml version="1.0"?><ListResourceRecordSetsResponse><ResourceRecordSets>${sets}</ResourceRecordSets>${tail}<MaxItems>100</MaxItems></ListResourceRecordSetsResponse>`;

	function pagedProvider(pages: ReadonlyMap<string, string>) {
		const asked: string[] = [];
		const provider = createRoute53DnsProvider({
			...options,
			offlineCache: false,
			fetchImpl: async (url) => {
				const query = new URL(String(url)).search;
				asked.push(query);
				const body = pages.get(query);
				return body === undefined
					? new Response("no such page", { status: 400 })
					: new Response(body, { status: 200 });
			},
		});
		return { provider, asked };
	}

	it("reads the next page from NextRecordName and NextRecordType until IsTruncated is false", async () => {
		const { provider, asked } = pagedProvider(
			new Map([
				[
					"?maxitems=100",
					page(
						set("a.example.test", "one.example"),
						"<IsTruncated>true</IsTruncated><NextRecordName>b.example.test.</NextRecordName><NextRecordType>CNAME</NextRecordType>",
					),
				],
				[
					"?maxitems=100&name=b.example.test.&type=CNAME",
					page(
						set("b.example.test", "two.example"),
						"<IsTruncated>false</IsTruncated>",
					),
				],
			]),
		);
		const listed = await provider.list(tenant, zone);
		expect(listed.map((record) => record.name)).toEqual([
			"a.example.test",
			"b.example.test",
		]);
		expect(asked).toEqual([
			"?maxitems=100",
			"?maxitems=100&name=b.example.test.&type=CNAME",
		]);
	});

	it("deletes a record that Route53 lists only on a later page", async () => {
		const bodies: string[] = [];
		const pages = new Map([
			[
				"?maxitems=100",
				page(
					set("a.example.test", "one.example"),
					"<IsTruncated>true</IsTruncated><NextRecordName>web.example.test.</NextRecordName><NextRecordType>CNAME</NextRecordType>",
				),
			],
			[
				"?maxitems=100&name=web.example.test.&type=CNAME",
				page(
					set("web.example.test", "funnel.example"),
					"<IsTruncated>false</IsTruncated>",
				),
			],
		]);
		const provider = createRoute53DnsProvider({
			...options,
			offlineCache: false,
			fetchImpl: async (url, init) => {
				if (init?.method === "POST") {
					bodies.push(String(init.body));
					return new Response("<ChangeResourceRecordSetsResponse/>", {
						status: 200,
					});
				}
				const body = pages.get(new URL(String(url)).search) ?? "";
				return new Response(body, { status: 200 });
			},
		});
		await provider.remove(tenant, zone, "web.example.test", "CNAME");
		expect(bodies[0]).toContain("<Name>web.example.test.</Name>");
		expect(bodies[0]).toContain("<Value>funnel.example.</Value>");
	});

	it("refuses a truncated page that names no next record", async () => {
		const { provider } = pagedProvider(
			new Map([
				[
					"?maxitems=100",
					page(
						set("a.example.test", "one.example"),
						"<IsTruncated>true</IsTruncated>",
					),
				],
			]),
		);
		await expect(provider.list(tenant, zone)).rejects.toMatchObject({
			code: "ROUTE53_UNREADABLE_RESPONSE",
		});
	});

	it("refuses a page cursor that repeats instead of looping", async () => {
		const looping = page(
			set("a.example.test", "one.example"),
			"<IsTruncated>true</IsTruncated><NextRecordName>a.example.test.</NextRecordName><NextRecordType>CNAME</NextRecordType>",
		);
		const { provider, asked } = pagedProvider(
			new Map([
				["?maxitems=100", looping],
				["?maxitems=100&name=a.example.test.&type=CNAME", looping],
			]),
		);
		await expect(provider.list(tenant, zone)).rejects.toMatchObject({
			code: "ROUTE53_UNREADABLE_RESPONSE",
		});
		expect(asked).toHaveLength(2);
	});
});
