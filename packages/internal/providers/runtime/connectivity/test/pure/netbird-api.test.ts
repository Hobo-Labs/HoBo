/**
 * Tests for the Netbird management API client.
 *
 * The module was 0% covered. It is a credentialed HTTP client that decides
 * which token goes on which request, tolerates two different API shapes per
 * endpoint, and normalizes responses whose field names differ by casing between
 * Netbird versions — every one of those is a place a silent wrong answer hides,
 * and none of it was pinned.
 *
 * `fetchImpl` is injected, so nothing here touches a network. Requests are
 * recorded and asserted: the URL, the method, the headers and the body are the
 * contract this client has with a real deployment, and they are what a version
 * bump would break.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HttpTransport, TransportRequest } from "@hobo/core";
import type { JsonValue } from "@hobo/fleet-network/json";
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
	createNetbirdApiClient,
	type NetbirdApiOptions,
} from "../../src/overlay/netbird-api.js";

const PACTS_DIR = join(
	dirname(fileURLToPath(import.meta.url)),
	"../../contracts/pacts",
);
const MANAGEMENT = "https://netbird.example.com";

type Substitute = { readonly status: number; readonly body?: string };

let pact: PactDocument;
const opened: { world: PactWorld; chaos: ChaosTransport; faults: number }[] =
	[];

beforeAll(async () => {
	pact = requirePact(
		await loadPactDirectory(PACTS_DIR),
		"NetbirdManagementApi",
	);
});

afterEach(() => {
	for (const { world, chaos, faults } of opened.splice(0)) {
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toEqual([]);
		expect(chaos.fired).toHaveLength(faults);
	}
});

function netbird(
	options: Partial<NetbirdApiOptions> = {},
	substitutes: Readonly<Record<number, Substitute>> = {},
	faults: readonly ChaosInjection[] = [],
) {
	const world = pactBackedTransport(pact);
	const substituting: HttpTransport = async (request) => {
		const substitute = substitutes[world.calls.length];
		const served = await world.transport(request);
		if (substitute === undefined) return served;
		return {
			status: substitute.status,
			headers: { "content-type": "application/json" },
			body: substitute.body ?? "",
		};
	};
	const chaos = chaosTransport(substituting, faults);
	opened.push({ world, chaos, faults: faults.length });
	return {
		world,
		chaos,
		client: createNetbirdApiClient({
			managementUrl: MANAGEMENT,
			fetchImpl: fetchFromTransport(chaos.transport),
			...options,
		}),
	};
}

const header = (request: TransportRequest | undefined, name: string) =>
	new Headers(request?.headers).get(name);

const reply = (body: JsonValue): Substitute => ({
	status: 200,
	body: JSON.stringify(body),
});

const admin = { accessToken: "T" };

describe("client construction", () => {
	it("strips trailing slashes from the management URL", () => {
		expect(
			netbird({ managementUrl: `${MANAGEMENT}///` }).client.managementUrl,
		).toBe(MANAGEMENT);
	});
});

describe("enrollPeer", () => {
	it("refuses without a setup key and says why", async () => {
		const { client, chaos } = netbird();
		const result = await client.enrollPeer({ name: "j1" });
		expect(result.enrolled).toBe(false);
		expect(result.notes[0]).toContain("setupKey required");
		// It must not have attempted a request it knows cannot succeed.
		expect(chaos.calls).toHaveLength(0);
	});

	it("validates a setup key and returns the peer", async () => {
		const { client, world } = netbird({ setupKey: "setup-key" });
		const result = await client.enrollPeer({ name: "j1" });

		expect(result.enrolled).toBe(true);
		expect(result.peer).toEqual({
			id: "peer-1",
			name: "j1",
			ip: "100.64.0.5",
			connected: true,
		});
		expect(result.notes).toEqual(["setup key validated"]);
		expect(world.calls[0]?.body).toEqual({ key: "setup-key", name: "j1" });
	});

	it("prefers a per-call setup key over the client default", async () => {
		const { client, world } = netbird({ setupKey: "CLIENT" });
		await client.enrollPeer({ name: "j1", setupKey: "setup-key" });
		expect(world.calls[0]?.body).toEqual({ key: "setup-key", name: "j1" });
	});

	it("falls back to /api/peers when validation is unavailable", async () => {
		const { client, world, chaos } = netbird(
			{ setupKey: "setup-key" },
			{ 0: { status: 404 } },
		);
		const result = await client.enrollPeer({ name: "j1" });

		expect(result.enrolled).toBe(true);
		expect(result.peer?.id).toBe("peer-1");
		expect(result.notes).toEqual(["enrolled via /api/peers"]);
		expect(world.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			"POST /api/setup-keys/validate",
			"POST /api/peers",
		]);
		// The fallback carries the setup key as a Token header, not a Bearer.
		expect(header(chaos.calls[1], "authorization")).toBe("Token setup-key");
	});

	it("reports both statuses when neither enrollment path works", async () => {
		const { client } = netbird(
			{ setupKey: "setup-key" },
			{ 0: { status: 404 }, 1: { status: 401 } },
		);
		const result = await client.enrollPeer({ name: "j1" });
		expect(result.enrolled).toBe(false);
		expect(result.notes[0]).toContain("404/401");
	});

	it("still reports success when the response carries no usable peer", async () => {
		const { client } = netbird(
			{ setupKey: "setup-key" },
			{ 0: reply({ unrelated: true }) },
		);
		const result = await client.enrollPeer({ name: "j1" });
		expect(result.enrolled).toBe(true);
		expect(result.peer).toBeUndefined();
	});
});

describe("listPeers", () => {
	const recorded = [
		{
			id: "peer-1",
			name: "j1",
			ip: "100.64.0.5",
			connected: true,
			dnsLabel: "j1.nb.local",
		},
	];

	it("reads the recorded bare array", async () => {
		const { client } = netbird(admin);
		expect(await client.listPeers()).toEqual(recorded);
	});

	it("reads a wrapped object the same way", async () => {
		const { client } = netbird(admin, {
			0: reply({
				peers: [
					{
						id: "peer-1",
						name: "j1",
						ip: "100.64.0.5",
						connected: true,
						dns_label: "j1.nb.local",
					},
				],
			}),
		});
		expect(await client.listPeers()).toEqual(recorded);
	});

	it("sends the admin token as a Bearer", async () => {
		const { client, chaos } = netbird({ accessToken: "TOKEN" });
		await client.listPeers();
		expect(header(chaos.calls[0], "authorization")).toBe("Bearer TOKEN");
		expect(header(chaos.calls[0], "accept")).toBe("application/json");
	});

	it("drops entries that carry neither id nor name", async () => {
		const { client } = netbird(admin, {
			0: reply([{ id: "a", name: "A" }, { ip: "1.2.3.4" }, null, "nope"]),
		});
		expect(await client.listPeers()).toHaveLength(1);
	});

	it("normalizes both casings and back-fills a missing field from the other", async () => {
		const { client } = netbird(admin, {
			0: reply([
				{ ID: "x", Name: "X", IP: "10.0.0.1", Connected: true },
				{ id: "only-id" },
				{ name: "only-name", address: "10.0.0.2", dns_label: "d" },
				{ id: "camel", name: "Camel", dnsLabel: "c" },
			]),
		});
		expect(await client.listPeers()).toEqual([
			{ id: "x", name: "X", ip: "10.0.0.1", connected: true },
			{ id: "only-id", name: "only-id", ip: "", connected: false },
			{
				id: "only-name",
				name: "only-name",
				ip: "10.0.0.2",
				connected: false,
				dnsLabel: "d",
			},
			{ id: "camel", name: "Camel", ip: "", connected: false, dnsLabel: "c" },
		]);
	});

	it("throws with the status when the request fails", async () => {
		const { client } = netbird(admin, {}, [{ at: 0, fault: "server-error" }]);
		await expect(client.listPeers()).rejects.toThrow(/500/);
	});
});

describe("listDnsNameserverGroups", () => {
	it("falls back to the older path when the current one is absent", async () => {
		const { client, world } = netbird(admin, { 0: { status: 404 } });
		const groups = await client.listDnsNameserverGroups();
		expect(world.calls.map((c) => c.path)).toEqual([
			"/api/dns/nameservers",
			"/api/dns/nameserver-groups",
		]);
		expect(groups[0]?.id).toBe("dns-1");
	});

	it("throws the original status when both paths fail", async () => {
		const { client } = netbird(admin, { 0: { status: 404 } }, [
			{ at: 0, fault: "server-error" },
		]);
		await expect(client.listDnsNameserverGroups()).rejects.toThrow(/500/);
	});

	it("defaults enabled to true and primary to false", async () => {
		const { client } = netbird(admin, {
			0: reply({
				groups: [
					{
						id: "g-1",
						name: "G",
						nameservers: [{ ip: "1.1.1.1", ns_type: "udp" }],
					},
				],
			}),
		});
		expect(await client.listDnsNameserverGroups()).toEqual([
			{
				id: "g-1",
				name: "G",
				nameservers: [{ ip: "1.1.1.1", nsType: "udp" }],
				domains: [],
				enabled: true,
				primary: false,
			},
		]);
	});
});

describe("an unreadable DNS group list", () => {
	it.each([
		["a body that is no list", {}],
		["an entry without an id", [{ name: "G" }]],
		["an entry without a name", [{ id: "g-1" }]],
	])("refuses %s", async (_name, body) => {
		const { client } = netbird(admin, { 0: reply(body) });
		await expect(client.listDnsNameserverGroups()).rejects.toThrow(
			/unreadable group list/u,
		);
	});
});

describe("upsertDnsNameserverGroup", () => {
	const group = {
		name: "hobo-acme",
		nameservers: [{ ip: "100.100.100.100" }],
		domains: ["hobo.test"],
		enabled: true,
	};

	it("POSTs to the collection when the group has no id", async () => {
		const { client, world } = netbird(admin);
		const saved = await client.upsertDnsNameserverGroup(group);
		expect(world.calls[0]?.method).toBe("POST");
		expect(saved.id).toBe("dns-1");
		// Defaults the wire format fills in on the caller's behalf.
		expect(world.calls[0]?.body).toMatchObject({
			description: "hobo hierarchical DNS",
			nameservers: [{ ip: "100.100.100.100", ns_type: "udp", port: 53 }],
			primary: false,
		});
	});

	it("PUTs to the member URL when the group has an id", async () => {
		const { client, chaos } = netbird(admin);
		await client.upsertDnsNameserverGroup({ ...group, id: "dns-1" });
		expect(chaos.calls[0]?.method).toBe("PUT");
		expect(chaos.calls[0]?.url).toBe(`${MANAGEMENT}/api/dns/nameservers/dns-1`);
	});

	it("returns the caller's group when the response is unusable", async () => {
		const { client } = netbird(admin, {}, [{ at: 0, fault: "malformed-body" }]);
		// A `{raw: "..."}` shape still normalizes, so the name falls back rather
		// than throwing — the caller gets something coherent either way.
		expect(await client.upsertDnsNameserverGroup(group)).toBeDefined();
	});

	it("throws with the status on failure", async () => {
		const { client } = netbird(admin, { 0: { status: 422 } });
		await expect(client.upsertDnsNameserverGroup(group)).rejects.toThrow(/422/);
	});
});

describe("createSetupKey", () => {
	it("applies the documented defaults", async () => {
		const { client, world } = netbird(admin);
		expect(await client.createSetupKey({ name: "join" })).toEqual({
			id: "setup-key-1",
			key: "A616097E-FCF0-48FA-9354-CA4A61142761",
		});
		expect(world.calls[0]?.body).toEqual({
			name: "join",
			type: "reusable",
			expires_in: 86400,
			auto_groups: [],
			usage_limit: 0,
		});
	});

	it("passes through an explicit type and expiry", async () => {
		const { client, world } = netbird(admin);
		await client.createSetupKey({
			name: "once",
			type: "one-off",
			expiresInSeconds: 60,
		});
		expect(world.calls[0]?.body).toMatchObject({
			type: "one-off",
			expires_in: 60,
		});
	});

	it("refuses a response missing the id or the key", async () => {
		for (const body of [{ id: "k" }, { key: "S" }, {}]) {
			const { client } = netbird(admin, { 0: reply(body) });
			await expect(client.createSetupKey({ name: "join" })).rejects.toThrow(
				/missing id\/key/,
			);
		}
	});

	it("throws with the status on failure", async () => {
		const { client } = netbird(admin, { 0: { status: 403 } });
		await expect(client.createSetupKey({ name: "join" })).rejects.toThrow(
			/403/,
		);
	});
});

describe("request shaping", () => {
	it("omits authorization entirely when no token is configured", async () => {
		const { client, chaos } = netbird();
		await client.listPeers();
		expect(header(chaos.calls[0], "authorization")).toBeNull();
	});

	it("sets a JSON content type only when there is a body", async () => {
		const { client, chaos } = netbird(admin);
		await client.listPeers();
		await client.createSetupKey({ name: "join" });
		expect(header(chaos.calls[0], "content-type")).toBeNull();
		expect(header(chaos.calls[1], "content-type")).toBe("application/json");
	});

	it("tolerates an empty response body", async () => {
		const { client } = netbird(admin, { 0: { status: 200, body: "" } });
		expect(await client.listPeers()).toEqual([]);
	});
});
