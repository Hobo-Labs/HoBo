/**
 * The Tailscale control-plane client.
 *
 * This is the one place in the overlay path that holds a tailnet API key, so
 * two things are pinned before anything about DNS: the key reaches exactly one
 * header, and it never appears in an error message. An API failure here is
 * reported by a caller into a log, and a client that echoed the response body
 * without bound — or the request it sent — is how a key ends up in a log
 * aggregator.
 *
 * The DNS behaviour worth pinning is the **merge**. `putSplitDns` reads the
 * live map first and writes it back with the caller's domains layered on top,
 * because the tailnet's split-DNS map is shared: a client that PATCHed only
 * its own domains onto an empty object would silently unroute every other
 * domain in the tailnet. That read-then-write is also why the fallback exists
 * — some API versions answer a PATCH with an empty body, and treating that as
 * "the map is now empty" would report a wipe that did not happen.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HttpTransport, TransportRequest } from "@hobo/core";
import {
	loadPactDirectory,
	type PactDocument,
} from "@hobo/testing-contract-harness";
import {
	fetchFromTransport,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { requirePact } from "../../contracts/helpers/pact-fetch.js";
import {
	createTailscaleApiClient,
	type TailscaleApiOptions,
} from "../../src/overlay/tailscale-api.js";

const PACTS_DIR = join(
	dirname(fileURLToPath(import.meta.url)),
	"../../contracts/pacts",
);

type Substitute = { readonly status: number; readonly body?: string };

let pact: PactDocument;
const worlds: PactWorld[] = [];

beforeAll(async () => {
	pact = requirePact(await loadPactDirectory(PACTS_DIR), "TailscaleControlApi");
});

afterEach(() => {
	for (const world of worlds.splice(0)) {
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toEqual([]);
	}
});

function openWorld(): PactWorld {
	const world = pactBackedTransport(pact);
	worlds.push(world);
	return world;
}

function tailscale(
	options: Partial<TailscaleApiOptions> = {},
	substitutes: Readonly<Record<number, Substitute>> = {},
) {
	const world = openWorld();
	const sent: TransportRequest[] = [];
	const transport: HttpTransport = async (request) => {
		sent.push(request);
		const substitute = substitutes[world.calls.length];
		const served = await world.transport(request);
		if (substitute === undefined) return served;
		return {
			status: substitute.status,
			headers: { "content-type": "application/json" },
			body: substitute.body ?? "",
		};
	};
	return {
		world,
		sent,
		api: createTailscaleApiClient({
			apiKey: "tskey-secret",
			tailnet: "example.com",
			fetchImpl: fetchFromTransport(transport),
			...options,
		}),
	};
}

const header = (request: TransportRequest | undefined, name: string) =>
	new Headers(request?.headers).get(name);

describe("client construction", () => {
	it("defaults the tailnet to the token's own", () => {
		// `-` is Tailscale's "whichever tailnet this key belongs to"; guessing a
		// name instead would address someone else's tailnet.
		expect(createTailscaleApiClient({ apiKey: "tskey-secret" }).tailnet).toBe(
			"-",
		);
	});

	it("uses an explicit tailnet", () => {
		expect(tailscale().api.tailnet).toBe("example.com");
	});

	it("addresses the public API by default", async () => {
		const { api, sent } = tailscale();
		await api.getDnsPreferences();
		expect(sent[0]?.url).toBe(
			"https://api.tailscale.com/api/v2/tailnet/example.com/dns/preferences",
		);
	});

	it("honours a self-hosted base", async () => {
		const { api, sent } = tailscale({
			apiBase: "https://headscale.internal/api/v2",
		});
		await api.getDnsPreferences();
		expect(sent[0]?.url).toBe(
			"https://headscale.internal/api/v2/tailnet/example.com/dns/preferences",
		);
	});

	it("tolerates a trailing slash on the base rather than doubling it", async () => {
		// A doubled slash is the kind of thing that 404s in production and works
		// against every mock.
		const { api, sent } = tailscale({
			apiBase: "https://headscale.internal/api/v2/",
		});
		await api.getDnsPreferences();
		expect(sent[0]?.url).not.toContain("//tailnet");
	});

	it("percent-encodes the tailnet in the path", async () => {
		// Tailnet names contain dots and can contain an @; an unencoded one
		// changes which path segment the API sees.
		const { api, world } = tailscale({ tailnet: "a b/c" });
		expect(await api.getDnsPreferences()).toEqual({ magicDNS: true });
		expect(world.calls[0]?.path).toBe(
			"/api/v2/tailnet/a%20b%2Fc/dns/preferences",
		);
	});
});

describe("authentication", () => {
	it("sends the key as a bearer token", async () => {
		const { api, sent } = tailscale();
		await api.getDnsPreferences();
		expect(header(sent[0], "authorization")).toBe("Bearer tskey-secret");
	});

	it("asks for JSON on every call", async () => {
		const { api, sent } = tailscale();
		await api.listDevices();
		expect(header(sent[0], "accept")).toBe("application/json");
	});

	it("declares a JSON content type only when it sends a body", async () => {
		// A content-type on a bodiless GET is harmless until some proxy decides
		// it is not.
		const { api, sent } = tailscale();
		await api.getDnsPreferences();
		expect(header(sent[0], "content-type")).toBeNull();
		await api.setDnsPreferences({ magicDNS: true });
		expect(header(sent[1], "content-type")).toBe("application/json");
	});

	it("sends no body at all on a read", async () => {
		const { api, sent } = tailscale();
		await api.getDnsPreferences();
		expect(sent[0]?.body).toBeUndefined();
	});

	it("keeps the key out of the failure message", async () => {
		// This message reaches a log. The key must not.
		const { api } = tailscale({}, { 0: { status: 401 } });
		await expect(api.getDnsPreferences()).rejects.toThrow(
			expect.objectContaining({
				message: expect.not.stringContaining("tskey-secret"),
			}),
		);
	});
});

describe("API failures", () => {
	it("names the method, path and status", async () => {
		// All three are needed to tell a wrong tailnet from a revoked key.
		const { api } = tailscale({}, { 0: { status: 403 } });
		await expect(api.getDnsPreferences()).rejects.toThrow(
			/tailscale api GET .*dns\/preferences failed \(403\)/u,
		);
	});

	it("includes the provider's own explanation", async () => {
		const { api } = tailscale(
			{},
			{ 0: { status: 400, body: "invalid tailnet" } },
		);
		await expect(api.listDevices()).rejects.toThrow(/invalid tailnet/u);
	});

	it("bounds the body it quotes", async () => {
		// An unbounded error body is an HTML login page pasted into a log line.
		const { api } = tailscale(
			{},
			{ 0: { status: 500, body: "x".repeat(5000) } },
		);
		const error = await api.listDevices().catch((error: Error) => error);
		expect(error).toBeInstanceOf(Error);
		expect(error instanceof Error ? error.message.length : 0).toBeLessThan(500);
	});

	it("still fails usefully when the body cannot be read", async () => {
		// A torn connection must not turn a 502 into an unhandled rejection from
		// `.text()`.
		const world = openWorld();
		const tornBody = () =>
			new ReadableStream({
				pull(controller) {
					controller.error(new Error("stream closed"));
				},
			});
		const api = createTailscaleApiClient({
			apiKey: "tskey-secret",
			tailnet: "example.com",
			fetchImpl: async (input, init) => {
				await world.fetchImpl(input, init);
				return new Response(tornBody(), { status: 502 });
			},
		});
		await expect(api.listDevices()).rejects.toThrow(/502/u);
		expect(world.calls).toHaveLength(1);
	});
});

describe("split DNS", () => {
	it("reads the tailnet's map", async () => {
		const { api } = tailscale();
		expect(await api.getSplitDns()).toEqual({
			"hobo.test": ["100.100.100.100"],
		});
	});

	it("drops an entry whose nameservers are not a list", async () => {
		// A scalar where a list belongs would crash the first consumer that
		// spread it; dropping the malformed row keeps the good ones usable.
		const { api } = tailscale(
			{},
			{
				0: {
					status: 200,
					body: JSON.stringify({ good: ["100.64.0.1"], bad: "100.64.0.2" }),
				},
			},
		);
		expect(await api.getSplitDns()).toEqual({ good: ["100.64.0.1"] });
	});

	it("hands back a nameserver list the caller can change without changing the next read", async () => {
		const { api } = tailscale();
		const list = (await api.getSplitDns())["hobo.test"];
		if (!Array.isArray(list)) throw new Error("expected a nameserver list");
		list.push("100.64.0.9");
		expect(await api.getSplitDns()).toEqual({
			"hobo.test": ["100.100.100.100"],
		});
	});

	it("keeps a __proto__ domain as a map entry", async () => {
		const { api } = tailscale(
			{},
			{ 0: { status: 200, body: '{"__proto__":["100.64.0.1"]}' } },
		);
		expect(Object.entries(await api.getSplitDns())).toEqual([
			["__proto__", ["100.64.0.1"]],
		]);
	});

	it("returns an empty map rather than throwing on an empty tailnet", async () => {
		const { api } = tailscale({ tailnet: "fresh.example.com" });
		expect(await api.getSplitDns()).toEqual({});
	});

	it("merges into the existing map instead of replacing it", async () => {
		// The tailnet's split-DNS map is shared. Writing only our own domains
		// would unroute every other domain in it.
		const { api, world } = tailscale({ tailnet: "shared.example.com" });
		await api.putSplitDns(["hobo.test"], ["100.100.100.100"]);
		expect(world.calls[1]?.body).toEqual({
			"other.internal": ["100.64.0.9"],
			"hobo.test": ["100.100.100.100"],
		});
	});

	it("overwrites a domain it already owns rather than appending", async () => {
		// Re-running a deploy must converge on one nameserver list, not
		// accumulate every one it ever wrote.
		const { api, world } = tailscale();
		await api.putSplitDns(["hobo.test"], ["100.100.100.101"]);
		expect(world.calls[1]?.body).toEqual({ "hobo.test": ["100.100.100.101"] });
	});

	it("writes several domains in one call", async () => {
		const { api, world } = tailscale({ tailnet: "fresh.example.com" });
		await api.putSplitDns(["a.hobo.test", "b.hobo.test"], ["100.100.100.100"]);
		expect(world.calls.map((c) => c.method)).toEqual(["GET", "PATCH"]);
		expect(Object.keys(Object(world.calls[1]?.body))).toEqual([
			"a.hobo.test",
			"b.hobo.test",
		]);
	});

	it("keys a domain exactly as written, dot and all", async () => {
		// Rewriting a leading dot would create a second entry beside the one the
		// tailnet already has.
		const { api, world } = tailscale({ tailnet: "fresh.example.com" });
		await api.putSplitDns([".hobo.test"], ["100.100.100.100"]);
		expect(world.calls[1]?.body).toEqual({ ".hobo.test": ["100.100.100.100"] });
	});

	it("returns the map the PATCH answered with", async () => {
		const { api, world } = tailscale();
		expect(await api.putSplitDns(["hobo.test"], ["100.100.100.101"])).toEqual({
			"hobo.test": ["100.100.100.101"],
		});
		expect(world.calls.map((c) => c.method)).toEqual(["GET", "PATCH"]);
	});

	it("falls back to a full PUT when the PATCH answers empty", async () => {
		// Some API versions answer a PATCH with no body. Reporting that as an
		// emptied map would announce a wipe that did not happen.
		const { api, world } = tailscale({ tailnet: "legacy.example.com" });
		await api.putSplitDns(["hobo.test"], ["100.100.100.100"]);
		expect(world.calls.map((c) => c.method)).toEqual([
			"GET",
			"PATCH",
			"PUT",
			"GET",
		]);
	});

	it("re-reads the live map after the fallback rather than guessing", async () => {
		const { api } = tailscale({ tailnet: "legacy.example.com" });
		expect(await api.putSplitDns(["hobo.test"], ["100.100.100.100"])).toEqual({
			"hobo.test": ["100.100.100.100"],
		});
	});
});

describe("DNS preferences", () => {
	it("reads the tailnet's preferences", async () => {
		const { api } = tailscale();
		expect(await api.getDnsPreferences()).toEqual({ magicDNS: true });
	});

	it("reports empty preferences rather than null", async () => {
		// A null would be dereferenced by the first caller that read `magicDNS`.
		const { api } = tailscale({}, { 0: { status: 200, body: "null" } });
		expect(await api.getDnsPreferences()).toEqual({});
	});

	it("sends the preferences it was given", async () => {
		const { api, world } = tailscale();
		await api.setDnsPreferences({ magicDNS: true, overrideLocalDNS: false });
		expect(world.calls[0]?.body).toEqual({
			magicDNS: true,
			overrideLocalDNS: false,
		});
	});

	it("returns what the API confirmed, not what was asked for", async () => {
		// The tailnet may clamp a preference; echoing the request would report a
		// setting that is not in force.
		const { api } = tailscale({ tailnet: "clamped.example.com" });
		expect(await api.setDnsPreferences({ magicDNS: true })).toEqual({
			magicDNS: false,
		});
	});

	it("falls back to the requested preferences when the API answers nothing", async () => {
		const { api } = tailscale({}, { 0: { status: 200, body: "null" } });
		expect(await api.setDnsPreferences({ magicDNS: true })).toEqual({
			magicDNS: true,
		});
	});

	it("treats a 204 as an empty answer rather than parsing no body", async () => {
		const { api } = tailscale({ tailnet: "legacy.example.com" });
		expect(await api.setDnsPreferences({ magicDNS: true })).toEqual({
			magicDNS: true,
		});
	});
});

describe("devices", () => {
	it("lists the tailnet's devices", async () => {
		const { api } = tailscale();
		expect(await api.listDevices()).toEqual([
			{
				id: "n1",
				name: "junction-1",
				addresses: ["100.64.0.2"],
				tags: ["tag:junction"],
			},
			{ id: "n2", name: "laptop-1", addresses: ["100.64.0.3"] },
		]);
	});

	it("returns an empty list for a tailnet with no devices", async () => {
		// Absent and empty are the same thing here; throwing would make a fresh
		// tailnet look broken.
		const { api } = tailscale({ tailnet: "fresh.example.com" });
		expect(await api.listDevices()).toEqual([]);
	});

	it("falls back to the hostname when a device has no name", async () => {
		const { api } = tailscale(
			{},
			{
				0: {
					status: 200,
					body: JSON.stringify({ devices: [{ id: "d1", hostname: "host-1" }] }),
				},
			},
		);
		expect((await api.listDevices())[0]?.name).toBe("host-1");
	});

	it("prefers the name over the hostname when both are present", async () => {
		const { api } = tailscale();
		expect((await api.listDevices())[0]?.name).toBe("junction-1");
	});

	it("reports empty strings rather than undefined for a nameless device", async () => {
		// Every consumer here formats these into output; undefined would render
		// as the word "undefined".
		const { api } = tailscale(
			{},
			{ 0: { status: 200, body: JSON.stringify({ devices: [{}] }) } },
		);
		expect((await api.listDevices())[0]).toMatchObject({
			id: "",
			name: "",
			addresses: [],
		});
	});

	it("omits tags entirely when a device has none", async () => {
		// An empty tag array reads as "explicitly untagged", which is a different
		// claim from "the API said nothing".
		const { api } = tailscale();
		expect((await api.listDevices())[1]).not.toHaveProperty("tags");
	});

	it("keeps the tags a device carries", async () => {
		const { api } = tailscale();
		expect((await api.listDevices())[0]?.tags).toEqual(["tag:junction"]);
	});
});
