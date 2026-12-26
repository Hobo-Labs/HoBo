import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseTenantId } from "@hobo/core";
import {
	isJsonArray,
	isJsonObject,
	type JsonObject,
	type JsonValue,
} from "@hobo/core/json";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import { createCloudflareDnsProvider } from "../src/dns.js";
import {
	CLOUDFLARE_API_ALLOWED_HOSTS,
	CLOUDFLARE_API_ALLOWED_PATH_PREFIXES,
} from "../src/transport.js";

const DNS_PACT_PATH = fileURLToPath(
	new URL("../contracts/provider-cloudflare-dns.pact.json", import.meta.url),
);
const DNS_PACT = parsePactDocument(
	JSON.parse(readFileSync(DNS_PACT_PATH, "utf8")),
	DNS_PACT_PATH,
);

const WRITER_TOKEN = "dns-token-0001";
const READER_TOKEN = "dns-token-readonly";
const ZONES = "GET /client/v4/zones?name=example.test&status=active";
const RECORDS = "/client/v4/zones/zone-1/dns_records";
const LOOKUP = `GET ${RECORDS}?type=CNAME&name=app.example.test`;
const CREATE = `POST ${RECORDS}`;
const REPLACE = `PUT ${RECORDS}/rec1`;
const DELETE = `DELETE ${RECORDS}/rec1`;

const worlds: PactWorld[] = [];
afterEach(() => {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
});

function pactWorld(lifecycle?: PactLifecycle): PactWorld {
	const world = pactBackedTransport(DNS_PACT, lifecycle ? { lifecycle } : {});
	worlds.push(world);
	return world;
}

function gatewayLifecycle(
	initial: "absent" | "present" | "observed",
	transitions: PactLifecycle["transitions"] = {},
	observed = "look up the gateway CNAME once it exists",
): PactLifecycle {
	return {
		initial,
		created: "present",
		creates: [CREATE],
		answers: {
			absent: { [LOOKUP]: "look up the gateway CNAME before it exists" },
			present: { [LOOKUP]: "look up the gateway CNAME once it exists" },
			moved: { [LOOKUP]: "look up the gateway CNAME after its target moved" },
			observed: { [LOOKUP]: observed },
		},
		transitions,
	};
}

function recordedBody(description: string): JsonObject {
	const body = DNS_PACT.interactions.find(
		(interaction) => interaction.description === description,
	)?.response.body;
	if (!isJsonObject(body)) throw new Error(`no recorded body: ${description}`);
	return body;
}

function recordedRows(description: string): JsonValue[] {
	const rows = recordedBody(description).result;
	if (!isJsonArray(rows)) throw new Error(`no recorded rows: ${description}`);
	return [...rows];
}

function calls(world: PactWorld): string[] {
	return world.calls.map((call) => `${call.method} ${call.path}`);
}

function lostWriteReplies(world: PactWorld): typeof fetch {
	return async (input, init) => {
		const response = await world.fetchImpl(input, init);
		return (init?.method ?? "GET") === "GET"
			? response
			: new Response("{", { status: response.status });
	};
}

function provider(fetchImpl: typeof fetch, apiToken = WRITER_TOKEN) {
	return createCloudflareDnsProvider({ apiToken, zoneId: "zone-1", fetchImpl });
}

const tenant = parseTenantId("tenant");
const zone = "example.test";
const record = {
	name: "app.example.test",
	type: "CNAME",
	content: "gateway.example.test",
	gatewayTarget: true,
} as const;
const first = { id: "rec1", ...record };
const second = {
	id: "rec2",
	...record,
	type: "TXT",
	content: "proof",
	ttl: 60,
};
const info = { page: 1, per_page: 1, count: 1, total_count: 2, total_pages: 2 };
const pageOne = { success: true, result: [first], result_info: info };

function undocumentedReplies(...responses: (JsonValue | Response)[]) {
	const seen: string[] = [];
	const fetchImpl: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		seen.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
		const reply = responses.shift();
		if (reply === undefined) throw new Error("no reply left for this call");
		return reply instanceof Response ? reply : Response.json(reply);
	};
	return { fetchImpl, seen };
}

describe("Cloudflare DNS inventory against the hand-authored pact", () => {
	it("defaults to the Cloudflare client v4 API inside the transport allowlist", async () => {
		const world = pactWorld();
		const urls: URL[] = [];
		const dns = createCloudflareDnsProvider({
			apiToken: WRITER_TOKEN,
			fetchImpl: (input, init) => {
				urls.push(new URL(String(input)));
				return world.fetchImpl(input, init);
			},
		});
		await expect(dns.resolveZoneId(zone)).resolves.toBe("zone-1");
		expect(urls.map(String)).toEqual([
			"https://api.cloudflare.com/client/v4/zones?name=example.test&status=active",
		]);
		for (const url of urls) {
			expect(CLOUDFLARE_API_ALLOWED_HOSTS).toContain(url.hostname);
			expect(
				CLOUDFLARE_API_ALLOWED_PATH_PREFIXES.some((prefix) =>
					url.pathname.startsWith(prefix),
				),
			).toBe(true);
		}
		expect(world.calls[0]?.headers?.authorization).toBe(
			`Bearer ${WRITER_TOKEN}`,
		);
	});

	it("keeps every page and its record types, including a later TXT proof", async () => {
		const world = pactWorld();
		const listed = await provider(world.fetchImpl).list(tenant, zone);
		expect(listed).toHaveLength(101);
		expect(listed.at(0)).toEqual({
			...record,
			name: "web-0.example.test",
			ttl: 300,
		});
		expect(listed.at(-1)).toEqual({
			...record,
			type: "TXT",
			content: "proof",
			ttl: 60,
		});
		expect(calls(world)).toEqual([
			`GET ${RECORDS}?per_page=100`,
			`GET ${RECORDS}?per_page=100&page=2`,
		]);
	});

	it("refuses to cache a zone from a lookup two accounts answer before creating records", async () => {
		const world = pactWorld({
			initial: "two-accounts",
			created: "one-account",
			creates: [],
			answers: {
				"two-accounts": { [ZONES]: "look up a zone name held by two accounts" },
				"one-account": {
					[ZONES]: "look up the zone the remaining account holds",
				},
			},
			transitions: { [ZONES]: "one-account" },
		});
		const dns = createCloudflareDnsProvider({
			apiToken: WRITER_TOKEN,
			fetchImpl: world.fetchImpl,
		});
		await expect(dns.upsert(tenant, zone, record)).rejects.toThrow(
			/cloudflare/i,
		);
		await expect(dns.resolveZoneId(zone)).resolves.toBe("zone-2");
		expect(calls(world)).toEqual(Array(2).fill(ZONES));
	});

	it("reconciles a lost create, update or delete reply with a fresh lookup and no second write", async () => {
		const world = pactWorld(
			gatewayLifecycle("absent", {
				[CREATE]: "present",
				[REPLACE]: "moved",
				[DELETE]: "absent",
			}),
		);
		const dns = provider(lostWriteReplies(world));
		const replacement = { ...record, content: "new.example.test", ttl: 60 };
		await dns.upsert(tenant, zone, record);
		await dns.upsert(tenant, zone, replacement);
		await dns.remove(tenant, zone, record.name, record.type);
		expect(calls(world)).toEqual([
			LOOKUP,
			CREATE,
			LOOKUP,
			LOOKUP,
			REPLACE,
			LOOKUP,
			LOOKUP,
			DELETE,
			LOOKUP,
		]);
		expect(world.countCreates()).toBe(1);
		expect(world.state()).toBe("absent");
	});

	it.each([
		[
			"a different id",
			"look up the gateway CNAME after another record replaced it",
		],
		[
			"a different target",
			"look up the gateway CNAME pointing at another target",
		],
		["a different TTL", "look up the gateway CNAME with a one-minute TTL"],
		["a proxied record", "look up the gateway CNAME once proxied"],
		["a different owner", "look up the gateway CNAME owned by another tool"],
	])("refuses to infer a successful update from %s", async (_, observed) => {
		const world = pactWorld(
			gatewayLifecycle("present", { [REPLACE]: "observed" }, observed),
		);
		await expect(
			provider(lostWriteReplies(world)).upsert(tenant, zone, record),
		).rejects.toThrow(/cloudflare/i);
		expect(calls(world)).toEqual([LOOKUP, REPLACE, LOOKUP]);
	});

	it("neither overwrites nor deletes a record HoBo made for another tenant", async () => {
		const world = pactWorld(gatewayLifecycle("present"));
		const dns = provider(world.fetchImpl);
		const other = parseTenantId("other-tenant");
		for (const change of [
			() => dns.upsert(other, zone, record),
			() => dns.remove(other, zone, record.name, record.type),
		])
			await expect(change()).rejects.toMatchObject({
				code: "RESOLVER_OWNERSHIP_UNPROVEN",
			});
		expect(calls(world)).toEqual([LOOKUP, LOOKUP]);
	});

	it("neither overwrites nor deletes a record another tool created", async () => {
		const world = pactWorld(
			gatewayLifecycle(
				"observed",
				{},
				"look up the gateway CNAME owned by another tool",
			),
		);
		const dns = provider(world.fetchImpl);
		for (const change of [
			() => dns.upsert(tenant, zone, record),
			() => dns.remove(tenant, zone, record.name, record.type),
		])
			await expect(change()).rejects.toMatchObject({
				code: "RESOLVER_OWNERSHIP_UNPROVEN",
			});
		expect(calls(world)).toEqual([LOOKUP, LOOKUP]);
	});

	it("keeps the tags a customer put on HoBo's record", async () => {
		const row = recordedRows("look up the gateway CNAME once it exists")[0];
		if (!isJsonObject(row)) throw new Error("no recorded gateway row");
		const bodies: string[] = [];
		const dns = provider(async (_, init) => {
			if (init?.method !== "PUT")
				return Response.json({
					success: true,
					result: [{ ...row, tags: ["team:web"] }],
				});
			bodies.push(String(init.body));
			return Response.json(
				recordedBody("overwrite the gateway CNAME with its own target"),
			);
		});
		await dns.upsert(tenant, zone, record);
		expect(bodies.map((body) => JSON.parse(body))).toEqual([
			expect.objectContaining({ tags: ["team:web"] }),
		]);
	});

	it("requires actual absence after an unreadable delete reply", async () => {
		const world = pactWorld(gatewayLifecycle("present"));
		await expect(
			provider(lostWriteReplies(world)).remove(
				tenant,
				zone,
				record.name,
				record.type,
			),
		).rejects.toThrow(/delete failed/);
		expect(calls(world)).toEqual([LOOKUP, DELETE, LOOKUP]);
	});

	it("does not acknowledge a rejected create, replacement or cleanup", async () => {
		const empty = pactWorld(gatewayLifecycle("absent"));
		const present = pactWorld(gatewayLifecycle("present"));
		await expect(
			provider(empty.fetchImpl, READER_TOKEN).upsert(tenant, zone, record),
		).rejects.toThrow(/create failed/);
		const existing = provider(present.fetchImpl, READER_TOKEN);
		await expect(existing.upsert(tenant, zone, record)).rejects.toThrow(
			/upsert failed/,
		);
		await expect(
			existing.remove(tenant, zone, record.name, record.type),
		).rejects.toThrow(/delete failed/);
		expect([...calls(empty), ...calls(present)]).toEqual([
			LOOKUP,
			CREATE,
			LOOKUP,
			REPLACE,
			LOOKUP,
			DELETE,
		]);
	});

	it("reports a write the pact does not record as a fidelity violation", async () => {
		const world = pactBackedTransport(DNS_PACT, {
			lifecycle: gatewayLifecycle("absent"),
		});
		await provider(world.fetchImpl)
			.upsert(tenant, zone, { ...record, content: "unrecorded.example.test" })
			.catch(() => undefined);
		expect(world.fidelityViolations()).toEqual([
			expect.objectContaining({ kind: "body-mismatch", method: "POST" }),
		]);
		const stranger = pactBackedTransport(DNS_PACT, {
			lifecycle: gatewayLifecycle("present"),
		});
		await provider(stranger.fetchImpl, "dns-token-unrecorded")
			.remove(tenant, zone, record.name, record.type)
			.catch(() => undefined);
		expect(stranger.fidelityViolations()).toEqual([
			expect.objectContaining({ kind: "header-mismatch", method: "DELETE" }),
		]);
	});
});

describe("Cloudflare DNS inventory refuses replies the documented API does not produce", () => {
	const laterPage = recordedBody("list zone records page 2 of 2");
	const laterInfo = laterPage.result_info;
	if (!isJsonObject(laterInfo)) throw new Error("page 2 has no result_info");
	const { result_info: _omitted, ...withoutInfo } = laterPage;

	it.each<[string, JsonValue]>([
		["missing metadata", withoutInfo],
		["stale page", { ...laterPage, result_info: { ...laterInfo, page: 1 } }],
		[
			"repeated id",
			{
				...laterPage,
				result: recordedRows("list zone records page 1 of 2").slice(0, 1),
			},
		],
		["missing row", { ...laterPage, result: [] }],
		[
			"inconsistent page count",
			{ ...laterPage, result_info: { ...laterInfo, total_pages: 1 } },
		],
		[
			"new total",
			{
				...laterPage,
				result_info: { ...laterInfo, total_count: 201, total_pages: 3 },
			},
		],
		["failed response", { ...laterPage, success: false }],
	])("discards the entire inventory on a later %s", async (_, next) => {
		const world = pactWorld();
		const seen: string[] = [];
		const dns = provider(async (input, init) => {
			const url = new URL(String(input));
			seen.push(`${url.pathname}${url.search}`);
			return url.searchParams.has("page")
				? Response.json(next)
				: world.fetchImpl(input, init);
		});
		await expect(dns.list(tenant, zone)).rejects.toThrow(/cloudflare/i);
		expect(seen).toEqual([
			`${RECORDS}?per_page=100`,
			`${RECORDS}?per_page=100&page=2`,
		]);
	});

	it("refuses a full page without a continuation decision", async () => {
		const { result_info: _info, ...fullPage } = recordedBody(
			"list zone records page 1 of 2",
		);
		const { fetchImpl } = undocumentedReplies(fullPage);
		await expect(provider(fetchImpl).list(tenant, zone)).rejects.toThrow(
			/cloudflare/i,
		);
	});

	it.each<[string, JsonValue]>([
		["missing success", { result: [] }],
		["missing result", { success: true }],
		["failed envelope", { success: false, result: [] }],
		[
			"error inside success",
			{ success: true, errors: [{ message: "failed" }], result: [] },
		],
		[
			"false absence",
			{ ...pageOne, result: [], result_info: { ...info, count: 0 } },
		],
		[
			"fractional page count",
			{ ...pageOne, result_info: { ...info, total_pages: 1.5 } },
		],
		["ambiguous pages", pageOne],
		[
			"multiple matches",
			{ success: true, result: [first, { ...first, id: "rec2" }] },
		],
		["wrong type", { success: true, result: [second] }],
		[
			"wrong name",
			{ success: true, result: [{ ...first, name: "other.example.test" }] },
		],
		["unsafe id", { success: true, result: [{ ...first, id: "../other" }] }],
	])("issues no write for %s", async (_, lookup) => {
		const { fetchImpl, seen } = undocumentedReplies(lookup, lookup);
		const dns = provider(fetchImpl);
		await expect(dns.upsert(tenant, zone, record)).rejects.toThrow(
			/cloudflare/i,
		);
		await expect(
			dns.remove(tenant, zone, record.name, record.type),
		).rejects.toThrow(/cloudflare/i);
		expect(seen).toEqual(Array(2).fill(LOOKUP));
	});

	it.each<[string, JsonValue]>([
		["a failed read", { success: false, result: [first] }],
		["an ambiguous read", pageOne],
		["a missing TTL", { success: true, result: [first] }],
	])("refuses to infer a successful update from %s", async (_, observed) => {
		const world = pactWorld(gatewayLifecycle("present"));
		const seen: string[] = [];
		const dns = provider(async (input, init) => {
			const method = init?.method ?? "GET";
			seen.push(method);
			if (seen.length === 3) return Response.json(observed);
			const response = await world.fetchImpl(input, init);
			return method === "GET"
				? response
				: new Response("{", { status: response.status });
		});
		await expect(dns.upsert(tenant, zone, record)).rejects.toThrow(
			/cloudflare/i,
		);
		expect(seen).toEqual(["GET", "PUT", "GET"]);
	});

	it("matches a looked-up name regardless of case and a trailing dot", async () => {
		const world = pactWorld(gatewayLifecycle("present"));
		const [row] = recordedRows("look up the gateway CNAME once it exists");
		if (!isJsonObject(row)) throw new Error("no recorded gateway row");
		const dns = provider(async (input, init) =>
			(init?.method ?? "GET") === "GET"
				? Response.json({
						...recordedBody("look up the gateway CNAME once it exists"),
						result: [{ ...row, name: "APP.example.test." }],
					})
				: world.fetchImpl(input, init),
		);
		await dns.remove(tenant, zone, record.name, record.type);
		expect(calls(world)).toEqual([DELETE]);
	});
});
