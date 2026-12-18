import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseTenantId } from "@hobo/core";
import { type MemberId, parseMemberId } from "@hobo/fleet-core";
import {
	isJsonObject,
	type JsonObject,
	parseJsonObject,
} from "@hobo/fleet-network/json";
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
const API_TOKEN = "operator-api-token-do-not-log";

const here = path.dirname(fileURLToPath(import.meta.url));
const tenant = parseTenantId("acme");
const memberId: MemberId = parseMemberId(
	"dev_0123456789abcdef0123456789abcdef",
);

type Recorded = Readonly<{
	url: string;
	method: string;
	headers: Headers;
	body: string;
	redirect: RequestRedirect | undefined;
}>;

type Reply = Readonly<{ status: number; body: string }>;

type RecordingFetch = Readonly<{ fetch: typeof fetch; calls: Recorded[] }>;

function recordingFetch(
	reply: (request: Recorded) => Reply | Error,
): RecordingFetch {
	const calls: Recorded[] = [];
	const fake: typeof fetch = async (input, init) => {
		const url =
			input instanceof Request
				? input.url
				: input instanceof URL
					? input.toString()
					: input;
		const body = init?.body;
		const recorded: Recorded = {
			url,
			method: (init?.method ?? "GET").toUpperCase(),
			headers: new Headers(init?.headers),
			body: body === undefined || body === null ? "" : String(body),
			redirect: init?.redirect,
		};
		calls.push(recorded);
		const result = reply(recorded);
		if (result instanceof Error) throw result;
		return new Response(result.body, {
			status: result.status,
			headers: { "content-type": "application/json" },
		});
	};
	return { fetch: fake, calls };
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

function bodyOf(call: Recorded | undefined): JsonObject {
	expect(call).toBeDefined();
	return parseJsonObject(call?.body ?? "{}");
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
	const opened: {
		world: PactWorld;
		chaos: ChaosTransport;
		faults: number;
	}[] = [];

	beforeAll(async () => {
		pact = requirePact(
			await loadPactDirectory(path.join(here, "pacts")),
			"TailscaleAuthKeysApi",
		);
	});

	afterEach(() => {
		for (const { world, chaos, faults } of opened.splice(0)) {
			expect(world.countUnmatched()).toBe(0);
			expect(world.fidelityViolations()).toEqual([]);
			expect(chaos.fired).toHaveLength(faults);
		}
	});

	function tailscaleApi(faults: readonly ChaosInjection[] = []) {
		const world = pactBackedTransport(pact);
		const chaos = chaosTransport(world.transport, faults);
		opened.push({ world, chaos, faults: faults.length });
		const inits: RequestInit[] = [];
		const served = fetchFromTransport(chaos.transport);
		const fetchImpl: typeof fetch = (input, init) => {
			inits.push(init ?? {});
			return served(input, init);
		};
		return { world, chaos, inits, fetchImpl };
	}

	const sentBody = (world: PactWorld, index: number): JsonObject => {
		const body = world.calls[index]?.body;
		if (!isJsonObject(body)) throw new Error(`call ${index} sent no JSON body`);
		return body;
	};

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
		const { fetchImpl } = tailscaleApi([{ at: 0, fault }]);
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
		const { fetch } = recordingFetch(() => ({
			status: 200,
			body: '{"id":"k1"}',
		}));
		const minter = createTailscaleCredentialMinter(options(fetch));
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
	const groups = [
		{ id: "grp-ci-0001", name: "fleet-ci" },
		{ id: "grp-gpu-0002", name: "gpu" },
		{ id: "grp-all-0003", name: "All" },
	];

	function netbirdReply(request: Recorded): Reply {
		if (request.method === "GET" && request.url.endsWith("/api/groups")) {
			return { status: 200, body: JSON.stringify(groups) };
		}
		if (request.method === "POST" && request.url.endsWith("/api/setup-keys")) {
			const sent = parseJsonObject(request.body);
			return {
				status: 200,
				body: JSON.stringify({
					id: 2531583362,
					key: NETBIRD_KEY,
					name: sent.name,
					expires: "2026-11-14T10:00:00Z",
					type: "one-off",
					valid: true,
					revoked: false,
					used_times: 0,
					state: "valid",
					auto_groups: sent.auto_groups,
					usage_limit: 1,
					ephemeral: false,
				}),
			};
		}
		return { status: 404, body: "{}" };
	}

	it("asks for a one-off setup key with usage limit 1, the expiry and exactly the tags' groups", async () => {
		const { fetch, calls } = recordingFetch(netbirdReply);
		const minter = createNetbirdCredentialMinter(options(fetch));
		expect(minter.provider).toBe("netbird");

		const outcome = await minter.mint({
			tenant,
			memberId,
			tags: ["fleet-ci", "gpu"],
			ttlMs: 600_000,
		});

		expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
			"GET https://api.example.test/api/groups",
			"POST https://api.example.test/api/setup-keys",
		]);
		for (const call of calls) {
			expect(call.headers.get("authorization")).toBe(`Token ${API_TOKEN}`);
			expect(call.redirect).toBe("error");
		}
		const body = bodyOf(calls[1]);
		expect(body.type).toBe("one-off");
		expect(body.usage_limit).toBe(1);
		expect(body.ephemeral).toBe(false);
		expect(body.auto_groups).toEqual(["grp-ci-0001", "grp-gpu-0002"]);
		expect(body.expires_in).toBe(86_400);
		expect(String(body.name)).toContain("hobo-fleet");

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		expect(outcome.value.$typeName).toBe("hobo.fleet.OverlayJoin");
		expect(outcome.value.provider).toBe("netbird");
		expect(outcome.value.credential).toBe(NETBIRD_KEY);
		expect(outcome.value.expiresAt).toBe("2026-11-14T10:00:00Z");
		expect(outcome.value.tags).toEqual(["fleet-ci", "gpu"]);
	});

	it("asks for exactly ttlMs when it is at least a day", async () => {
		const { fetch, calls } = recordingFetch(netbirdReply);
		const minter = createNetbirdCredentialMinter(options(fetch));
		await minter.mint({ tenant, memberId, tags: [], ttlMs: 2 * 86_400_000 });
		expect(calls).toHaveLength(1);
		expect(bodyOf(calls[0]).expires_in).toBe(172_800);
		expect(bodyOf(calls[0]).auto_groups).toEqual([]);
	});

	it("refuses a tag with no NetBird group and mints nothing", async () => {
		const { fetch, calls } = recordingFetch(netbirdReply);
		const minter = createNetbirdCredentialMinter(options(fetch));
		const outcome = await minter.mint({
			tenant,
			memberId,
			tags: ["fleet-ci", "no-such-group"],
			ttlMs: 600_000,
		});
		expect(!outcome.ok && outcome.error.code).toBe("invalid-request");
		expect(!outcome.ok && outcome.error.detail?.tag).toBe("no-such-group");
		expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
	});

	it.each([
		[
			"the group lookup fails",
			(r: Recorded) =>
				r.method === "GET" ? { status: 401, body: "{}" } : netbirdReply(r),
		],
		[
			"the setup-key request fails",
			(r: Recorded) =>
				r.method === "POST"
					? { status: 422, body: '{"message":"bad"}' }
					: netbirdReply(r),
		],
		["the network fails", () => new TypeError("fetch failed")],
		[
			"the reply has no key",
			(r: Recorded) =>
				r.method === "POST"
					? { status: 200, body: '{"id":1}' }
					: netbirdReply(r),
		],
	])("returns unavailable when %s", async (_label, reply) => {
		const { fetch } = recordingFetch(reply);
		const minter = createNetbirdCredentialMinter(options(fetch));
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
		const { fetch } = recordingFetch(netbirdReply);
		const minter = createNetbirdCredentialMinter(options(fetch));
		const { value, lines } = await captureOutput(() =>
			minter.mint({ tenant, memberId, tags: ["gpu"], ttlMs: 600_000 }),
		);
		expect(value.ok).toBe(true);
		for (const line of lines) {
			expect(line).not.toContain(NETBIRD_KEY);
			expect(line).not.toContain(API_TOKEN);
		}
	});
});

describe("minter construction", () => {
	it("does not throw and makes no request until mint is called", () => {
		const { fetch, calls } = recordingFetch(() => ({ status: 500, body: "" }));
		createTailscaleCredentialMinter(options(fetch));
		createNetbirdCredentialMinter(options(fetch));
		expect(calls).toHaveLength(0);
	});
});
