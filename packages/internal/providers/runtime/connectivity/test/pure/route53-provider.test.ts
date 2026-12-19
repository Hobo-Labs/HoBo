import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseTenantId } from "@hobo/core";
import { createMemoryDnsProvider } from "@hobo/fleet-network";
import type { JsonObject } from "@hobo/fleet-network/json";
import {
	loadPactDirectory,
	type PactDocument,
} from "@hobo/testing-contract-harness";
import {
	type ChaosInjection,
	type ChaosTransport,
	chaosTransport,
	fetchFromTransport,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { requirePact } from "../../contracts/helpers/pact-fetch.js";
import {
	createDnsProviderFromConfig,
	createRoute53DnsProvider,
	parseListResourceRecordSets,
} from "../../src/dns/route53-provider.js";

const TENANT = parseTenantId("acme");
const ZONE = "example.com";
const ZONE_ID = "Z123";
const FORBIDDEN_ZONE_ID = "ZFORBIDDEN";
const RRSET_PATH = `/2013-04-01/hostedzone/${ZONE_ID}/rrset/`;
const LIST_PATH = `/2013-04-01/hostedzone/${ZONE_ID}/rrset?maxitems=100`;
const PACTS_DIR = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../contracts/pacts",
);

let pact: PactDocument;

beforeAll(async () => {
	pact = requirePact(await loadPactDirectory(PACTS_DIR), "Route53DnsApi");
});

const opened: { world: PactWorld; chaos: ChaosTransport; faults: number }[] =
	[];

afterEach(() => {
	for (const { world, chaos, faults } of opened.splice(0)) {
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toEqual([]);
		expect(chaos.fired).toHaveLength(faults);
	}
});

function route53Api(faults: readonly ChaosInjection[] = []) {
	const world = pactBackedTransport(pact);
	const chaos = chaosTransport(world.transport, faults);
	opened.push({ world, chaos, faults: faults.length });
	return { world, chaos, fetchImpl: fetchFromTransport(chaos.transport) };
}

const provider = (fetchImpl: typeof fetch, extra: JsonObject = {}) =>
	createRoute53DnsProvider({
		accessKeyId: "AKIA",
		secretAccessKey: "secret",
		hostedZoneId: ZONE_ID,
		allowUnsigned: true,
		fetchImpl,
		...extra,
	});

const sentBody = (world: PactWorld, index: number) =>
	String(world.calls[index]?.body ?? "");

const listXml = (
	sets: { name: string; type: string; ttl?: number; value: string }[],
) =>
	`<?xml version="1.0"?><ListResourceRecordSetsResponse>${sets
		.map(
			(s) =>
				`<ResourceRecordSet><Name>${s.name}</Name><Type>${s.type}</Type>${
					s.ttl === undefined ? "" : `<TTL>${s.ttl}</TTL>`
				}<ResourceRecords><ResourceRecord><Value>${s.value}</Value></ResourceRecord></ResourceRecords></ResourceRecordSet>`,
		)
		.join("")}</ListResourceRecordSetsResponse>`;

it("selects an explicitly supplied DNS adapter by its operator-defined ID", () => {
	const custom = { ...createMemoryDnsProvider(), kind: "campus-dns" };
	expect(
		createDnsProviderFromConfig({
			kind: "campus-dns",
			providers: new Map([["campus-dns", () => custom]]),
		}),
	).toBe(custom);
});

describe("upsert", () => {
	it("POSTs a ChangeResourceRecordSets batch to the zone's rrset URL", async () => {
		const { world, chaos, fetchImpl } = route53Api();
		await provider(fetchImpl).upsert(TENANT, ZONE, {
			name: "web",
			type: "A",
			content: "203.0.113.1",
			ttl: 60,
		});

		expect(world.calls).toHaveLength(1);
		expect(world.calls[0]?.method).toBe("POST");
		expect(chaos.calls[0]?.url).toBe(
			`https://route53.amazonaws.com${RRSET_PATH}`,
		);
		expect(sentBody(world, 0)).toContain("<Action>UPSERT</Action>");
		expect(sentBody(world, 0)).toContain("<Type>A</Type>");
		expect(sentBody(world, 0)).toContain("<TTL>60</TTL>");
	});

	it("qualifies a bare name into the zone", async () => {
		const { world, fetchImpl } = route53Api();
		await provider(fetchImpl).upsert(TENANT, ZONE, {
			name: "web",
			type: "A",
			content: "203.0.113.1",
		});
		expect(sentBody(world, 0)).toContain(`<Name>web.${ZONE}.</Name>`);
	});

	it("leaves an already-qualified name alone", async () => {
		const { world, fetchImpl } = route53Api();
		await provider(fetchImpl).upsert(TENANT, ZONE, {
			name: `web.${ZONE}.`,
			type: "A",
			content: "203.0.113.1",
		});
		expect(sentBody(world, 0)).toContain(`<Name>web.${ZONE}.</Name>`);
	});

	it("defaults TTL to 300 when the record omits one", async () => {
		const { world, fetchImpl } = route53Api();
		await provider(fetchImpl).upsert(TENANT, ZONE, {
			name: "web",
			type: "A",
			content: "203.0.113.1",
		});
		expect(sentBody(world, 0)).toContain("<TTL>300</TTL>");
	});

	it("root-dots a CNAME target, as Route53 requires", async () => {
		const { world, fetchImpl } = route53Api();
		await provider(fetchImpl).upsert(TENANT, ZONE, {
			name: "web",
			type: "CNAME",
			content: "gateway.ts.net",
		});
		expect(sentBody(world, 0)).toContain("<Value>gateway.ts.net.</Value>");
	});

	it("does not double-dot a CNAME target that is already rooted", async () => {
		const { world, fetchImpl } = route53Api();
		await provider(fetchImpl).upsert(TENANT, ZONE, {
			name: "web",
			type: "CNAME",
			content: "gateway.ts.net.",
		});
		expect(sentBody(world, 0)).toContain("<Value>gateway.ts.net.</Value>");
		expect(sentBody(world, 0)).not.toContain("gateway.ts.net..");
	});

	it("escapes XML metacharacters rather than emitting them raw", async () => {
		const { world, fetchImpl } = route53Api();
		await provider(fetchImpl).upsert(TENANT, ZONE, {
			name: "web",
			type: "TXT",
			content: 'a&b<c>d"e',
		});
		const value = /<Value>([^<]*)<\/Value>/.exec(sentBody(world, 0))?.[1];
		expect(value).toContain("a&amp;b&lt;c&gt;d");
		expect(value).toContain("&quot;e");
		expect(value).not.toMatch(/[<>"]/);
	});

	it("surfaces an HTTP failure with status and a bounded body", async () => {
		const { fetchImpl } = route53Api();
		await expect(
			provider(fetchImpl, { hostedZoneId: FORBIDDEN_ZONE_ID }).upsert(
				TENANT,
				ZONE,
				{ name: "web", type: "A", content: "203.0.113.1" },
			),
		).rejects.toThrow(
			/route53 UPSERT failed \(403\): [\s\S]*<Code>AccessDenied<\/Code>/,
		);
	});

	it("records the record locally after a successful write", async () => {
		const { fetchImpl } = route53Api();
		const p = provider(fetchImpl);
		await p.upsert(TENANT, ZONE, {
			name: "web",
			type: "A",
			content: "203.0.113.1",
		});
		expect([...p.store.values()]).toContainEqual(
			expect.objectContaining({ name: "web", type: "A" }),
		);
	});
});

describe("zone resolution", () => {
	it("prefers an explicit hostedZoneId", async () => {
		const { world, fetchImpl } = route53Api();
		await provider(fetchImpl).upsert(TENANT, ZONE, {
			name: "w",
			type: "A",
			content: "192.0.2.4",
		});
		expect(world.calls[0]?.path).toBe(RRSET_PATH);
	});

	it("accepts a zone that is itself a Z-prefixed id", async () => {
		const { world, fetchImpl } = route53Api();
		await createRoute53DnsProvider({
			accessKeyId: "AKIA",
			secretAccessKey: "s",
			allowUnsigned: true,
			fetchImpl,
		}).upsert(TENANT, ZONE_ID, {
			name: "w",
			type: "A",
			content: "192.0.2.4",
		});
		expect(world.calls[0]?.path).toBe(RRSET_PATH);
	});

	it("refuses a named zone with no hostedZoneId rather than guessing", async () => {
		const { world, fetchImpl } = route53Api();
		await expect(
			createRoute53DnsProvider({
				accessKeyId: "AKIA",
				secretAccessKey: "s",
				allowUnsigned: true,
				fetchImpl,
			}).upsert(TENANT, ZONE, { name: "w", type: "A", content: "192.0.2.4" }),
		).rejects.toThrow(/hostedZoneId required/);
		expect(world.calls).toHaveLength(0);
	});
});

describe("list and the offline mirror", () => {
	it("returns parsed records and mirrors them locally", async () => {
		const { world, fetchImpl } = route53Api();
		const p = provider(fetchImpl);
		const records = await p.list(TENANT, ZONE);
		expect(world.calls[0]?.path).toBe(LIST_PATH);
		expect(records).toEqual([
			{
				name: `web.${ZONE}`,
				type: "CNAME",
				content: "funnel.ts.net",
				ttl: 300,
				gatewayTarget: true,
			},
		]);
		expect(p.store.size).toBe(1);
	});

	it("follows NextRecordName and NextRecordType until IsTruncated is false", async () => {
		const { world, fetchImpl } = route53Api();
		const records = await provider(fetchImpl, {
			hostedZoneId: "ZPAGED",
		}).list(TENANT, ZONE);
		expect(world.calls.map((call) => call.path)).toEqual([
			"/2013-04-01/hostedzone/ZPAGED/rrset?maxitems=100",
			"/2013-04-01/hostedzone/ZPAGED/rrset?maxitems=100&name=web.example.com.&type=CNAME",
		]);
		expect(records.map((record) => record.content).sort()).toEqual([
			"edge.ts.net",
			"funnel.ts.net",
		]);
	});

	it("decodes the quoted character-strings Route53 lists for TXT record sets", async () => {
		const { fetchImpl } = route53Api();
		const records = await provider(fetchImpl, { hostedZoneId: "ZTXT" }).list(
			TENANT,
			ZONE,
		);
		expect(records.map(({ name, content }) => ({ name, content }))).toEqual([
			{ name: "spf.example.com", content: "v=spf1 include:example.net ~all" },
			{ name: "dkim.example.com", content: `${"a".repeat(255)}tail` },
			{ name: "quoted.example.com", content: 'say "hi" \\ there' },
		]);
	});

	it("refuses to report a truncated body as an empty zone", async () => {
		const { fetchImpl } = route53Api([{ at: 0, fault: "truncated-body" }]);
		await expect(provider(fetchImpl).list(TENANT, ZONE)).rejects.toThrow(
			/incomplete ListResourceRecordSetsResponse/,
		);
	});

	it("never serves the mirror for a truncated body, even with offlineCache on", async () => {
		const { fetchImpl } = route53Api([{ at: 1, fault: "truncated-body" }]);
		const p = provider(fetchImpl, { offlineCache: true });
		await p.upsert(TENANT, ZONE, {
			name: "web",
			type: "A",
			content: "203.0.113.1",
		});
		await expect(p.list(TENANT, ZONE)).rejects.toThrow(
			/incomplete ListResourceRecordSetsResponse/,
		);
	});

	it("never hides an HTTP auth failure behind the mirror", async () => {
		const { fetchImpl } = route53Api();
		const p = provider(fetchImpl, {
			hostedZoneId: FORBIDDEN_ZONE_ID,
			offlineCache: true,
		});
		await expect(
			p.upsert(TENANT, ZONE, {
				name: "web",
				type: "A",
				content: "203.0.113.1",
			}),
		).rejects.toThrow(/failed \(403\)/);
		await expect(p.list(TENANT, ZONE)).rejects.toThrow(/failed \(403\)/);
	});

	it("serves the mirror on a network error when offlineCache is enabled", async () => {
		const { fetchImpl } = route53Api([{ at: 1, fault: "network-error" }]);
		const p = provider(fetchImpl, { offlineCache: true });
		await p.upsert(TENANT, ZONE, {
			name: "web",
			type: "A",
			content: "203.0.113.1",
		});
		expect(await p.list(TENANT, ZONE)).toEqual([
			expect.objectContaining({ name: "web", type: "A" }),
		]);
	});

	it("propagates a network error when offlineCache is off", async () => {
		const { fetchImpl } = route53Api([{ at: 0, fault: "network-error" }]);
		await expect(provider(fetchImpl).list(TENANT, ZONE)).rejects.toThrow(
			/connection reset by peer/,
		);
	});

	it("scopes the mirror to the requesting tenant and zone", async () => {
		const { fetchImpl } = route53Api([{ at: 1, fault: "network-error" }]);
		const p = provider(fetchImpl, { offlineCache: true });
		await p.upsert(TENANT, ZONE, {
			name: "web",
			type: "A",
			content: "203.0.113.1",
		});
		expect(await p.list(parseTenantId("other"), ZONE)).toEqual([]);
	});
});

describe("remove", () => {
	it("deletes a record already known locally without listing first", async () => {
		const { world, fetchImpl } = route53Api();
		const p = provider(fetchImpl);
		await p.upsert(TENANT, ZONE, {
			name: "web",
			type: "A",
			content: "203.0.113.1",
		});
		await p.remove(TENANT, ZONE, "web", "A");
		expect(world.calls.map((call) => call.path)).toEqual([
			RRSET_PATH,
			RRSET_PATH,
		]);
		expect(sentBody(world, 1)).toContain("<Action>DELETE</Action>");
		expect(p.store.size).toBe(0);
	});

	it("lists to recover the exact RRSet when the record is unknown", async () => {
		const { world, fetchImpl } = route53Api();
		await provider(fetchImpl).remove(TENANT, ZONE, `web.${ZONE}`, "CNAME");
		expect(world.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
			`GET ${LIST_PATH}`,
			`POST ${RRSET_PATH}`,
		]);
		expect(sentBody(world, 1)).toContain("<Action>DELETE</Action>");
		expect(sentBody(world, 1)).toContain("<Value>funnel.ts.net.</Value>");
		expect(sentBody(world, 1)).toContain("<TTL>300</TTL>");
	});

	it("refuses rather than inventing placeholder content", async () => {
		const { world, fetchImpl } = route53Api();
		await expect(
			provider(fetchImpl).remove(TENANT, ZONE, "ghost", "A"),
		).rejects.toThrow(/unknown record A ghost/);
		expect(world.calls.map((call) => call.method)).toEqual(["GET"]);
	});
});

describe("parseListResourceRecordSets", () => {
	it("strips the trailing dot from names and values", () => {
		expect(
			parseListResourceRecordSets(
				listXml([
					{ name: "web.example.com.", type: "CNAME", value: "gw.ts.net." },
				]),
			),
		).toEqual([
			{
				name: "web.example.com",
				type: "CNAME",
				content: "gw.ts.net",
				gatewayTarget: true,
			},
		]);
	});

	it("marks only CNAMEs as gateway targets", () => {
		const parsed = parseListResourceRecordSets(
			listXml([
				{ name: "a.example.com.", type: "A", value: "203.0.113.1" },
				{ name: "c.example.com.", type: "CNAME", value: "gw.ts.net." },
			]),
		);
		expect(parsed.map((r) => r.gatewayTarget)).toEqual([false, true]);
	});

	it("skips record types outside the supported set", () => {
		const parsed = parseListResourceRecordSets(
			listXml([
				{ name: "a.example.com.", type: "NS", value: "ns1.example.com." },
				{ name: "b.example.com.", type: "SOA", value: "ns1.example.com." },
				{ name: "c.example.com.", type: "MX", value: "10 mail.example.com." },
				{ name: "d.example.com.", type: "TXT", value: "hello" },
			]),
		);
		expect(parsed.map((r) => r.type)).toEqual(["TXT"]);
	});

	it("skips a set missing a name, type or value", () => {
		expect(
			parseListResourceRecordSets(
				"<ListResourceRecordSetsResponse><ResourceRecordSet><Type>A</Type></ResourceRecordSet></ListResourceRecordSetsResponse>",
			),
		).toEqual([]);
	});

	it("omits ttl entirely when the set carries none", () => {
		const [record] = parseListResourceRecordSets(
			listXml([{ name: "a.example.com.", type: "A", value: "203.0.113.1" }]),
		);
		expect(record).not.toHaveProperty("ttl");
	});

	it("returns nothing for xml containing no record sets", () => {
		expect(parseListResourceRecordSets("<empty/>")).toEqual([]);
		expect(parseListResourceRecordSets("")).toEqual([]);
	});
});

describe("createDnsProviderFromConfig", () => {
	it("builds a Cloudflare provider from either credential spelling", () => {
		for (const credentials of [
			{ apiToken: "t" },
			{ CLOUDFLARE_API_TOKEN: "t" },
		])
			expect(
				createDnsProviderFromConfig({ kind: "cloudflare", credentials }),
			).toBeDefined();
	});

	it("refuses Cloudflare without a token", () => {
		expect(() =>
			createDnsProviderFromConfig({ kind: "cloudflare", credentials: {} }),
		).toThrow(/requires credentials.apiToken/);
	});

	it("builds a Route53 provider that reaches the pact through the supplied fetch", async () => {
		for (const credentials of [
			{ accessKeyId: "a", secretAccessKey: "s", hostedZoneId: ZONE_ID },
			{
				AWS_ACCESS_KEY_ID: "a",
				AWS_SECRET_ACCESS_KEY: "s",
				hostedZoneId: ZONE_ID,
			},
		]) {
			const { world, fetchImpl } = route53Api();
			const built = createDnsProviderFromConfig({
				kind: "route53",
				credentials,
				allowUnsigned: true,
				fetchImpl,
			});
			expect(await built.list(TENANT, ZONE)).toHaveLength(1);
			expect(world.calls[0]?.headers?.["x-amz-access-key-id"]).toBe("a");
		}
	});

	it("refuses Route53 when either half of the key pair is missing", () => {
		for (const credentials of [
			{ accessKeyId: "a" },
			{ secretAccessKey: "s" },
			{},
		])
			expect(() =>
				createDnsProviderFromConfig({ kind: "route53", credentials }),
			).toThrow(/requires credentials.accessKeyId and secretAccessKey/);
	});

	it("defaults allowUnsigned to false, so production always signs", async () => {
		const { world, fetchImpl } = route53Api();
		const signed = createDnsProviderFromConfig({
			kind: "route53",
			credentials: {
				accessKeyId: "AKIAEXAMPLE",
				secretAccessKey: "fixture-secret",
				hostedZoneId: ZONE_ID,
			},
			fetchImpl,
		});
		await signed.list(TENANT, ZONE);
		expect(world.calls[0]?.headers?.authorization).toMatch(
			/^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\//,
		);
		expect(world.calls[0]?.headers).not.toHaveProperty("x-amz-access-key-id");
	});

	it("names the unsupported kind it was given", () => {
		expect(() => createDnsProviderFromConfig({ kind: "bind9" })).toThrow(
			/unsupported kind bind9/,
		);
	});
});
