import path from "node:path";
import { fileURLToPath } from "node:url";
import { type HttpTransport, parseTenantId } from "@hobo/core";
import { type MemberId, parseMemberId } from "@hobo/fleet-core";
import { isJsonObject, type JsonObject } from "@hobo/fleet-network/json";
import {
	loadPactDirectory,
	type PactDocument,
} from "@hobo/testing-contract-harness";
import {
	type ChaosFault,
	type ChaosInjection,
	type ChaosTransport,
	chaosTransport,
	fetchFromTransport,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { requirePact } from "../../contracts/helpers/pact-fetch.js";
import {
	createNetbirdCredentialMinter,
	createTailscaleCredentialMinter,
	type OverlayMinterOptions,
} from "../../src/minters/index.js";

const PACT_TAILSCALE_KEY = "tskey-auth-kPACT1CNTRL-pactpactpactpactpactpact";
const NETBIRD_KEY = "A616097E-FCF0-48FA-9354-CA4A61142761";
const NETBIRD_FLEET_CI_GROUP = "ch8i4ug6lnn4g9hqv7mg";
const NETBIRD_GPU_GROUP = "ch8i4ug6lnn4g9hqv7n0";
const API_TOKEN = "operator-api-token-do-not-log";

const here = path.dirname(fileURLToPath(import.meta.url));
const tenant = parseTenantId("acme");
const memberId: MemberId = parseMemberId(
	"dev_0123456789abcdef0123456789abcdef",
);

type Substitute = Readonly<{ status: number; body: string }>;

type ApiPlan = Readonly<{
	faults?: readonly ChaosInjection[];
	substitutes?: Readonly<Record<number, Substitute>>;
}>;

const opened: {
	world: PactWorld;
	chaos: ChaosTransport;
	faults: number;
}[] = [];

afterEach(() => {
	for (const { world, chaos, faults } of opened.splice(0)) {
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toEqual([]);
		expect(chaos.fired).toHaveLength(faults);
	}
});

function providerApi(pact: PactDocument, plan: ApiPlan = {}) {
	const world = pactBackedTransport(pact);
	const substituting: HttpTransport = async (request) => {
		const substitute = plan.substitutes?.[world.calls.length];
		const served = await world.transport(request);
		if (substitute === undefined) return served;
		return {
			status: substitute.status,
			headers: { "content-type": "application/json" },
			body: substitute.body,
		};
	};
	const faults = plan.faults ?? [];
	const chaos = chaosTransport(substituting, faults);
	opened.push({ world, chaos, faults: faults.length });
	const inits: RequestInit[] = [];
	const served = fetchFromTransport(chaos.transport);
	const fetchImpl: typeof fetch = (input, init) => {
		inits.push(init ?? {});
		return served(input, init);
	};
	return { world, chaos, inits, fetchImpl };
}

function sentBody(world: PactWorld, index: number): JsonObject {
	const body = world.calls[index]?.body;
	if (!isJsonObject(body)) throw new Error(`call ${index} sent no JSON body`);
	return body;
}

function options(
	fetchImpl: typeof fetch,
	overrides: Partial<OverlayMinterOptions> = {},
): OverlayMinterOptions {
	return {
		apiBase: "https://api.example.test",
		organisation: "example.com",
		credential: async () => API_TOKEN,
		fetch: fetchImpl,
		...overrides,
	};
}

async function captureOutput<T>(
	run: () => Promise<T>,
): Promise<{ value: T; lines: string[] }> {
	const lines: string[] = [];
	const sink = (...args: readonly unknown[]): void => {
		lines.push(args.map((a) => String(a)).join(" "));
	};
	const spies = [
		vi.spyOn(console, "log").mockImplementation(sink),
		vi.spyOn(console, "info").mockImplementation(sink),
		vi.spyOn(console, "warn").mockImplementation(sink),
		vi.spyOn(console, "error").mockImplementation(sink),
		vi.spyOn(console, "debug").mockImplementation(sink),
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			lines.push(String(chunk));
			return true;
		}),
		vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
			lines.push(String(chunk));
			return true;
		}),
	];
	try {
		const value = await run();
		return { value, lines };
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
}

describe("createTailscaleCredentialMinter", () => {
	let pact: PactDocument;

	beforeAll(async () => {
		pact = requirePact(
			await loadPactDirectory(path.join(here, "pacts")),
			"TailscaleAuthKeysApi",
		);
	});

	const tailscaleApi = (plan: ApiPlan = {}) => providerApi(pact, plan);

	it("asks for one non-reusable, pre-authorised key with the expiry and exactly the tags", async () => {
		const { world, chaos, inits, fetchImpl } = tailscaleApi();
		const minter = createTailscaleCredentialMinter(options(fetchImpl));
		expect(minter.provider).toBe("tailscale");

		const outcome = await minter.mint({
			tenant,
			memberId,
			tags: ["tag:fleet-ci"],
			ttlMs: 600_000,
		});

		expect(world.calls).toHaveLength(1);
		expect(world.calls[0]?.method).toBe("POST");
		expect(chaos.calls[0]?.url).toBe(
			"https://api.example.test/api/v2/tailnet/example.com/keys",
		);
		const headers = new Headers(chaos.calls[0]?.headers);
		expect(headers.get("authorization")).toBe(`Bearer ${API_TOKEN}`);
		expect(headers.get("content-type")).toContain("application/json");
		expect(inits[0]?.redirect).toBe("error");
		const body = sentBody(world, 0);
		expect(body.expirySeconds).toBe(600);
		expect(body.capabilities).toEqual({
			devices: {
				create: {
					reusable: false,
					ephemeral: false,
					preauthorized: true,
					tags: ["tag:fleet-ci"],
				},
			},
		});
		expect(String(body.description)).toMatch(/^[A-Za-z0-9 -]{1,50}$/);

		expect(outcome).toEqual({
			ok: true,
			value: {
				$typeName: "hobo.fleet.OverlayJoin",
				provider: "tailscale",
				credential: PACT_TAILSCALE_KEY,
				expiresAt: "2026-11-13T10:10:00Z",
				tags: ["tag:fleet-ci"],
			},
		});
	});

	it("prefixes bare fleet tags with tag: and keeps exactly that set", async () => {
		const { world, fetchImpl } = tailscaleApi();
		const minter = createTailscaleCredentialMinter(options(fetchImpl));
		const outcome = await minter.mint({
			tenant,
			memberId,
			tags: ["fleet-ci", "tag:gpu", "fleet-ci"],
			ttlMs: 600_000,
		});
		expect(sentBody(world, 0).capabilities).toEqual({
			devices: {
				create: expect.objectContaining({ tags: ["tag:fleet-ci", "tag:gpu"] }),
			},
		});
		expect(outcome.ok && outcome.value.tags).toEqual([
			"tag:fleet-ci",
			"tag:gpu",
		]);
	});

	it("rounds a sub-second remainder of ttlMs up to whole seconds", async () => {
		const { world, fetchImpl } = tailscaleApi();
		const minter = createTailscaleCredentialMinter(options(fetchImpl));
		const outcome = await minter.mint({
			tenant,
			memberId,
			tags: ["tag:fleet-ci"],
			ttlMs: 599_500,
		});
		expect(sentBody(world, 0).expirySeconds).toBe(600);
		expect(outcome.ok).toBe(true);
	});

	it("refuses a malformed tag or a non-positive ttl without calling the provider", async () => {
		const { world, fetchImpl } = tailscaleApi();
		const minter = createTailscaleCredentialMinter(options(fetchImpl));
		const badTag = await minter.mint({
			tenant,
			memberId,
			tags: ["tag:Has Space"],
			ttlMs: 600_000,
		});
		const badTtl = await minter.mint({ tenant, memberId, tags: [], ttlMs: 0 });
		expect(badTag.ok).toBe(false);
		expect(!badTag.ok && badTag.error.code).toBe("invalid-request");
		expect(badTtl.ok).toBe(false);
		expect(!badTtl.ok && badTtl.error.code).toBe("invalid-request");
		expect(world.calls).toHaveLength(0);
	});

	it.each<[string, ChaosFault]>([
		["a 429 refusal from the provider", "rate-limited"],
		["a 500 from the provider", "server-error"],
		["a network failure", "network-error"],
		["a timeout", "timeout"],
		["a 200 that is not JSON", "malformed-body"],
		["a 200 whose body is cut short", "truncated-body"],
	])("returns unavailable on %s", async (_label, fault) => {
		const { fetchImpl } = tailscaleApi({ faults: [{ at: 0, fault }] });
		const minter = createTailscaleCredentialMinter(options(fetchImpl));
		const outcome = await minter.mint({
			tenant,
			memberId,
			tags: ["tag:fleet-ci"],
			ttlMs: 600_000,
		});
		expect(outcome.ok).toBe(false);
		expect(!outcome.ok && outcome.error.code).toBe("unavailable");
		expect(JSON.stringify(outcome)).not.toContain(API_TOKEN);
	});

	it("returns unavailable on a 200 the contract does not allow: one without a key", async () => {
		const { fetchImpl } = tailscaleApi({
			substitutes: { 0: { status: 200, body: '{"id":"k1"}' } },
		});
		const minter = createTailscaleCredentialMinter(options(fetchImpl));
		const outcome = await minter.mint({
			tenant,
			memberId,
			tags: ["tag:fleet-ci"],
			ttlMs: 600_000,
		});
		expect(!outcome.ok && outcome.error.code).toBe("unavailable");
		expect(JSON.stringify(outcome)).not.toContain(API_TOKEN);
	});

	it("returns unavailable when the API token cannot be read", async () => {
		const { world, fetchImpl } = tailscaleApi();
		const minter = createTailscaleCredentialMinter(
			options(fetchImpl, {
				credential: async () => {
					throw new Error("secret store down");
				},
			}),
		);
		const outcome = await minter.mint({
			tenant,
			memberId,
			tags: [],
			ttlMs: 600_000,
		});
		expect(!outcome.ok && outcome.error.code).toBe("unavailable");
		expect(world.calls).toHaveLength(0);
	});

	it("writes no output line carrying the credential or the API token", async () => {
		const { fetchImpl } = tailscaleApi();
		const minter = createTailscaleCredentialMinter(options(fetchImpl));
		const { value, lines } = await captureOutput(() =>
			minter.mint({ tenant, memberId, tags: ["tag:fleet-ci"], ttlMs: 600_000 }),
		);
		expect(value.ok).toBe(true);
		for (const line of lines) {
			expect(line).not.toContain(PACT_TAILSCALE_KEY);
			expect(line).not.toContain(API_TOKEN);
		}
	});
});

describe("createNetbirdCredentialMinter", () => {
	let pact: PactDocument;

	beforeAll(async () => {
		pact = requirePact(
			await loadPactDirectory(path.join(here, "pacts")),
			"NetbirdSetupKeysApi",
		);
	});

	const netbirdApi = (plan: ApiPlan = {}) => providerApi(pact, plan);

	it("asks for a one-off setup key with usage limit 1, the expiry and exactly the tags' groups", async () => {
		const { world, chaos, inits, fetchImpl } = netbirdApi();
		const minter = createNetbirdCredentialMinter(options(fetchImpl));
		expect(minter.provider).toBe("netbird");

		const outcome = await minter.mint({
			tenant,
			memberId,
			tags: ["fleet-ci", "gpu"],
			ttlMs: 600_000,
		});

		expect(chaos.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
			"GET https://api.example.test/api/groups",
			"POST https://api.example.test/api/setup-keys",
		]);
		for (const call of chaos.calls) {
			expect(new Headers(call.headers).get("authorization")).toBe(
				`Token ${API_TOKEN}`,
			);
		}
		for (const init of inits) expect(init.redirect).toBe("error");
		const body = sentBody(world, 1);
		expect(body.type).toBe("one-off");
		expect(body.usage_limit).toBe(1);
		expect(body.ephemeral).toBe(false);
		expect(body.auto_groups).toEqual([
			NETBIRD_FLEET_CI_GROUP,
			NETBIRD_GPU_GROUP,
		]);
		expect(body.expires_in).toBe(86_400);
		expect(String(body.name)).toContain("hobo-fleet");

		expect(outcome).toEqual({
			ok: true,
			value: {
				$typeName: "hobo.fleet.OverlayJoin",
				provider: "netbird",
				credential: NETBIRD_KEY,
				expiresAt: "2026-11-14T10:00:00Z",
				tags: ["fleet-ci", "gpu"],
			},
		});
	});

	it("asks for exactly ttlMs when it is at least a day", async () => {
		const { world, fetchImpl } = netbirdApi();
		const minter = createNetbirdCredentialMinter(options(fetchImpl));
		await minter.mint({ tenant, memberId, tags: [], ttlMs: 2 * 86_400_000 });
		expect(world.calls).toHaveLength(1);
		expect(sentBody(world, 0).expires_in).toBe(172_800);
		expect(sentBody(world, 0).auto_groups).toEqual([]);
	});

	it("refuses a tag with no NetBird group and mints nothing", async () => {
		const { world, fetchImpl } = netbirdApi();
		const minter = createNetbirdCredentialMinter(options(fetchImpl));
		const outcome = await minter.mint({
			tenant,
			memberId,
			tags: ["fleet-ci", "no-such-group"],
			ttlMs: 600_000,
		});
		expect(!outcome.ok && outcome.error.code).toBe("invalid-request");
		expect(!outcome.ok && outcome.error.detail?.tag).toBe("no-such-group");
		expect(world.calls.filter((c) => c.method === "POST")).toHaveLength(0);
	});

	it.each<[string, ApiPlan]>([
		[
			"the group lookup fails",
			{ substitutes: { 0: { status: 401, body: "{}" } } },
		],
		[
			"the setup-key request fails",
			{ substitutes: { 1: { status: 422, body: '{"message":"bad"}' } } },
		],
		["the network fails", { faults: [{ at: 0, fault: "network-error" }] }],
		[
			"the reply has no key",
			{ substitutes: { 1: { status: 200, body: '{"id":1}' } } },
		],
	])("returns unavailable when %s", async (_label, plan) => {
		const { fetchImpl } = netbirdApi(plan);
		const minter = createNetbirdCredentialMinter(options(fetchImpl));
		const outcome = await minter.mint({
			tenant,
			memberId,
			tags: ["fleet-ci"],
			ttlMs: 600_000,
		});
		expect(!outcome.ok && outcome.error.code).toBe("unavailable");
		expect(JSON.stringify(outcome)).not.toContain(API_TOKEN);
	});

	it("writes no output line carrying the credential or the API token", async () => {
		const { fetchImpl } = netbirdApi();
		const minter = createNetbirdCredentialMinter(options(fetchImpl));
		const { value, lines } = await captureOutput(() =>
			minter.mint({ tenant, memberId, tags: ["fleet-ci"], ttlMs: 600_000 }),
		);
		expect(value.ok).toBe(true);
		for (const line of lines) {
			expect(line).not.toContain(NETBIRD_KEY);
			expect(line).not.toContain(API_TOKEN);
		}
	});
});

describe("minter construction", () => {
	it("does not throw and makes no request until mint is called", async () => {
		const pacts = await loadPactDirectory(path.join(here, "pacts"));
		const tailscale = providerApi(requirePact(pacts, "TailscaleAuthKeysApi"));
		const netbird = providerApi(requirePact(pacts, "NetbirdSetupKeysApi"));
		createTailscaleCredentialMinter(options(tailscale.fetchImpl));
		createNetbirdCredentialMinter(options(netbird.fetchImpl));
		expect(tailscale.world.calls).toHaveLength(0);
		expect(netbird.world.calls).toHaveLength(0);
	});
});
