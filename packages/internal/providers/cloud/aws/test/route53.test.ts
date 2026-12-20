import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseTenantId } from "@hobo/core";
import { isJsonArray, isJsonObject, isJsonString } from "@hobo/core/json-value";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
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

const ROUTE53_PACT_PATH = fileURLToPath(
	new URL("../contracts/provider-aws-route53.pact.json", import.meta.url),
);
const ROUTE53_PACT_JSON = JSON.parse(readFileSync(ROUTE53_PACT_PATH, "utf8"));

function inState<Entry>(entry: Entry, state: string): boolean {
	return (
		isJsonObject(entry) &&
		isJsonArray(entry.providerStates) &&
		entry.providerStates.some(
			(recorded) => isJsonObject(recorded) && recorded.name === state,
		)
	);
}

const opened: PactWorld[] = [];

function route53World(state: string) {
	const interactions = (
		isJsonArray(ROUTE53_PACT_JSON.interactions)
			? ROUTE53_PACT_JSON.interactions
			: []
	).filter((entry) => inState(entry, state));
	if (interactions.length === 0)
		throw new Error(`the Route53 pact has no provider state ${state}`);
	const world = pactBackedTransport(
		parsePactDocument(
			{
				consumer: ROUTE53_PACT_JSON.consumer,
				provider: ROUTE53_PACT_JSON.provider,
				metadata: ROUTE53_PACT_JSON.metadata,
				interactions,
			},
			`${ROUTE53_PACT_PATH} [${state}]`,
		),
	);
	opened.push(world);
	const bodies: string[] = [];
	const asked: string[] = [];
	const fetchImpl: typeof fetch = async (url, init) => {
		asked.push(new URL(String(url)).search);
		if (isJsonString(init?.body)) bodies.push(init.body);
		return world.fetchImpl(url, init);
	};
	return { world, fetchImpl, bodies, asked };
}

afterEach(() => {
	for (const world of opened.splice(0)) {
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toEqual([]);
	}
});

describe("Route53 offline recovery follows the failure boundary", () => {
	it("preserves HTTP status even when the response detail contains (0)", async () => {
		const provider = createRoute53DnsProvider({
			...options,
			fetchImpl: route53World("access denied").fetchImpl,
		});
		await expect(provider.list(tenant, zone)).rejects.toMatchObject({
			code: "ROUTE53_HTTP_FAILURE",
			status: 403,
		});
	});

	it("propagates signing and response stream failures", async () => {
		const failure = new Error("unavailable");
		const neverAsked = route53World("two pages");
		const unsigned = createRoute53DnsProvider({
			...options,
			signRequest: async () => {
				throw failure;
			},
			fetchImpl: neverAsked.fetchImpl,
		});
		await expect(unsigned.list(tenant, zone)).rejects.toBe(failure);
		expect(neverAsked.world.calls).toEqual([]);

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
	function recordingProvider(state: string) {
		const { fetchImpl, bodies, world } = route53World(state);
		const provider = createRoute53DnsProvider({
			...options,
			offlineCache: false,
			fetchImpl,
		});
		return { provider, bodies, world };
	}

	const sentValue = (body: string | undefined) =>
		/<Value>([^<]*)<\/Value>/.exec(body ?? "")?.[1];

	it("quotes a TXT value, which Route53 rejects unquoted", async () => {
		const { provider, bodies } = recordingProvider("txt quoted");
		await provider.upsert(tenant, zone, {
			name: "_hobo",
			type: "TXT",
			content: 'v=hobo1 note="a\\b"',
		});
		expect(sentValue(bodies[0])).toBe(
			"&quot;v=hobo1 note=\\&quot;a\\\\b\\&quot;&quot;",
		);
	});

	it("reports an UPSERT body the contract does not record", async () => {
		const { provider, world } = recordingProvider("txt quoted");
		await provider.upsert(tenant, zone, {
			name: "_hobo",
			type: "TXT",
			content: "v=hobo1 note=unrecorded",
		});
		opened.splice(opened.indexOf(world), 1);
		expect(world.fidelityViolations()).toMatchObject([
			{ kind: "body-mismatch", method: "POST" },
		]);
	});

	it("splits a TXT value longer than one 255-character string", async () => {
		const { provider, bodies } = recordingProvider("txt split");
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
		const { provider, bodies } = recordingProvider("txt listed");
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
		const { fetchImpl, asked } = route53World("two pages");
		const provider = createRoute53DnsProvider({
			...options,
			offlineCache: false,
			fetchImpl,
		});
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
		const { fetchImpl, bodies } = route53World("web on a later page");
		const provider = createRoute53DnsProvider({
			...options,
			offlineCache: false,
			fetchImpl,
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
