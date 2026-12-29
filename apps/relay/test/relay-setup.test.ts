import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import {
	createRelaySetupMcp,
	RELAY_SETUP_PROVIDE_TOOL,
	RELAY_SETUP_STATUS_TOOL,
	RelaySetupWriteError,
} from "@hobo/ci-gh-actions";
import { repoPath } from "@hobo/repo-root";
import { parseInfisicalBinding } from "@hobo/secrets-infisical";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import * as runtimeConfig from "../platform/relay-runtime-config.js";
import {
	createHttpEntry,
	http,
	RELAY_START_STATES,
	type RelaySetupHost,
	relaySetupGaps,
	relaySetupOrigin,
} from "../src/entry.js";
import {
	acceptRelaySetupValue,
	createInfisicalRelaySetupWriter,
	RELAY_SETUP_ENTRIES,
	restorePem,
} from "../src/relay-setup.js";

const INFISICAL_PACT = parsePactDocument(
	JSON.parse(
		readFileSync(
			repoPath(
				import.meta.url,
				"packages/internal/providers/secrets/infisical/contracts/pacts/infisical-api.pact.json",
			),
			"utf8",
		),
	),
);
const ORIGIN = "https://relay.example";
const binding = parseInfisicalBinding({
	siteUrl: "https://store.example",
	projectId: "proj-1",
	environment: "prod",
	secretPath: "/owner-setup",
});
const MISSING = ["HOBO_CI_CONFIG_JSON", "HOBO_CI_GITHUB_APP_PRIVATE_KEY"];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (closers.length) await closers.pop()?.();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function incomplete(): Promise<never> {
	return Promise.reject(
		new runtimeConfig.RelayRuntimeConfigError(
			"invalid relay configuration",
			MISSING,
			{
				missing: MISSING,
				invalid: [],
			},
		),
	);
}

async function serve(entry: ReturnType<typeof createHttpEntry>) {
	const server = createServer(entry);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	closers.push(
		() =>
			new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			),
	);
	const { port } = z.object({ port: z.number() }).parse(server.address());
	return `http://127.0.0.1:${port}`;
}

const Events = z.object({ jsonrpc: z.literal("2.0"), result: z.json() });

async function rpc(
	base: string,
	method: string,
	params: Record<string, z.infer<ReturnType<typeof z.json>>>,
	session?: string,
) {
	const response = await fetch(`${base}/mcp`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": "2025-11-25",
			...(session === undefined ? undefined : { "Mcp-Session-Id": session }),
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	const text = await response.text();
	const data = text
		.split("\n")
		.filter((line) => line.startsWith("data: "))
		.map((line) => line.slice("data: ".length));
	return {
		status: response.status,
		session: response.headers.get("mcp-session-id") ?? undefined,
		result: Events.parse(JSON.parse(data[0] ?? text)).result,
	};
}

function setupHost(write?: () => Promise<void>): RelaySetupHost {
	const mcp = createRelaySetupMcp({
		publicOrigin: ORIGIN,
		gaps: () => relaySetupGaps(incomplete),
		entries: RELAY_SETUP_ENTRIES,
		accept: acceptRelaySetupValue,
		write,
	});
	closers.push(() => mcp.close());
	return { origin: ORIGIN, handle: mcp.handle };
}

describe("the relay's setup mode on the Vercel entry", () => {
	const initialize = {
		protocolVersion: "2025-11-25",
		capabilities: { elicitation: {} },
		clientInfo: { name: "claude-ai", version: "1" },
	};

	it("keeps public setup read-only across requests even with a bound store", async () => {
		vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "relay.example");
		vi.spyOn(runtimeConfig, "relayConfigSourceFromEnv").mockReturnValue({
			kind: "infisical",
			binding,
			read: incomplete,
		});
		const first = await serve(http);
		const second = await serve(http);
		const opened = await rpc(first, "initialize", initialize);
		expect(opened.status).toBe(200);
		expect(opened.session).toBeUndefined();
		const tools = await rpc(second, "tools/list", {});
		expect(tools.result).toMatchObject({
			tools: [
				{ name: RELAY_SETUP_STATUS_TOOL, annotations: { readOnlyHint: true } },
			],
		});
		const status = await rpc(second, "tools/call", {
			name: RELAY_SETUP_STATUS_TOOL,
			arguments: {},
		});
		expect(status.result).toMatchObject({
			structuredContent: {
				state: RELAY_START_STATES.notConfigured,
				missing: MISSING,
				invalid: [],
				providable: [],
				writable: false,
			},
		});
	});

	it("preserves an explicitly injected host's configured writer", async () => {
		const write = vi.fn(async () => undefined);
		const host = setupHost(write);
		const base = await serve(
			createHttpEntry(incomplete, { setup: () => host }),
		);
		const opened = await rpc(base, "initialize", initialize);
		expect(opened.status).toBe(200);
		expect(opened.session).toBeDefined();
		const tools = await rpc(base, "tools/list", {}, opened.session);
		expect(JSON.stringify(tools.result)).toContain(RELAY_SETUP_PROVIDE_TOOL);
		const status = await rpc(
			base,
			"tools/call",
			{ name: RELAY_SETUP_STATUS_TOOL, arguments: {} },
			opened.session,
		);
		expect(
			z
				.object({ structuredContent: z.record(z.string(), z.json()) })
				.parse(status.result).structuredContent,
		).toEqual({
			state: RELAY_START_STATES.notConfigured,
			missing: MISSING,
			invalid: [],
			providable: MISSING,
			writable: true,
		});
		expect(write).not.toHaveBeenCalled();
	});

	it("keeps /readyz and CI routes fail-closed and answers OAuth discovery with 404", async () => {
		const host = setupHost();
		const base = await serve(
			createHttpEntry(incomplete, { setup: () => host }),
		);
		const ready = await fetch(`${base}/readyz`);
		expect(ready.status).toBe(503);
		expect(await ready.json()).toMatchObject({
			ready: false,
			state: RELAY_START_STATES.notConfigured,
		});
		expect(
			(await fetch(`${base}/ci/github/webhooks`, { method: "POST" })).status,
		).toBe(503);
		expect((await fetch(`${base}/ci/accounts/self/leases`)).status).toBe(503);
		expect(
			(await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).status,
		).toBe(404);
	});

	it("answers 503 at /mcp when there is no setup host, and leaves a configured relay untouched", async () => {
		const closed = await serve(
			createHttpEntry(incomplete, { setup: () => undefined }),
		);
		expect((await fetch(`${closed}/mcp`, { method: "POST" })).status).toBe(503);
		const setup = vi.fn((): RelaySetupHost | undefined => undefined);
		const configured = await serve(
			createHttpEntry(
				async () => ({
					origin: ORIGIN,
					handle: async (request: Request) =>
						new Response(`relay ${new URL(request.url).pathname}`),
				}),
				{ setup },
			),
		);
		expect(
			await (await fetch(`${configured}/mcp`, { method: "POST" })).text(),
		).toBe("relay /mcp");
		expect(setup).not.toHaveBeenCalled();
	});

	it("reports a configured relay and reads its origin from the production URL", async () => {
		expect(await relaySetupGaps(async () => "ready")).toEqual({
			state: "configured",
			missing: [],
			invalid: [],
		});
		expect(
			relaySetupOrigin({ VERCEL_PROJECT_PRODUCTION_URL: "hobo-ci.vercel.app" }),
		).toBe("https://hobo-ci.vercel.app");
		expect(
			relaySetupOrigin({ VERCEL_PROJECT_PRODUCTION_URL: "a/b" }),
		).toBeUndefined();
		expect(relaySetupOrigin({})).toBeUndefined();
	});
});

describe("what setup mode accepts", () => {
	it("offers every non-derived relay entry, the derived keys never", () => {
		const names = RELAY_SETUP_ENTRIES.map((entry) => entry.name);
		expect(names).toContain("HOBO_CI_CONFIG_JSON");
		expect(names).toContain("HOBO_CI_GITHUB_APP_PRIVATE_KEY");
		for (const derived of [
			"HOBO_CI_SESSION_KEY",
			"CRON_SECRET",
			"HOBO_CI_SANDBOX_PROXY_TOKEN_KEY",
		])
			expect(names).not.toContain(derived);
		expect(
			acceptRelaySetupValue("CRON_SECRET", "x".repeat(40)),
		).toBeUndefined();
	});

	it("restores a private key whose line breaks were lost, and refuses what the loader refuses", () => {
		const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
			.privateKey.export({ type: "pkcs8", format: "pem" })
			.toString();
		const pasted = pem.replace(/\n/gu, " ");
		expect(restorePem(pasted)).toBe(pem);
		expect(
			acceptRelaySetupValue("HOBO_CI_GITHUB_APP_PRIVATE_KEY", pasted),
		).toBe(pem);
		expect(
			acceptRelaySetupValue("HOBO_CI_GITHUB_APP_PRIVATE_KEY", "not a key"),
		).toBeUndefined();
		expect(
			acceptRelaySetupValue("HOBO_CI_PUBLIC_URL", " https://relay.example "),
		).toBe("https://relay.example");
		expect(
			acceptRelaySetupValue("HOBO_CI_PUBLIC_URL", "http://relay.example/x"),
		).toBeUndefined();
		expect(acceptRelaySetupValue("NOT_A_RELAY_KEY", "x")).toBeUndefined();
	});
});

describe("the setup writer", () => {
	const VALUE = "relay-config-fixture";

	function store() {
		const world = pactBackedTransport(INFISICAL_PACT);
		return {
			world,
			sent: () => world.calls.map((call) => `${call.method} ${call.path}`),
		};
	}

	function expectContract(world: PactWorld) {
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toEqual([]);
	}

	it("signs in once as the writer, writes each entry to the relay's folder and revokes the token", async () => {
		const { world, sent } = store();
		await createInfisicalRelaySetupWriter(binding, { fetch: world.fetchImpl })(
			{ clientId: "owner-client", clientSecret: "fixture-client-secret" },
			new Map([["HOBO_CI_CONFIG_JSON", VALUE]]),
		);
		expect(sent()).toEqual([
			"POST /api/v1/auth/universal-auth/login",
			expect.stringMatching(
				/^GET \/api\/v4\/secrets\/HOBO_CI_CONFIG_JSON.*viewSecretValue=false/u,
			),
			"POST /api/v4/secrets/HOBO_CI_CONFIG_JSON",
			expect.stringMatching(
				/^GET \/api\/v4\/secrets\/HOBO_CI_CONFIG_JSON.*viewSecretValue=false/u,
			),
			"PATCH /api/v4/secrets/HOBO_CI_CONFIG_JSON",
			"POST /api/v1/auth/token/revoke",
		]);
		expectContract(world);
	});

	it("reports an entry HoBo did not make as itself, leaves it unchanged and revokes the token", async () => {
		const { world, sent } = store();
		const fetchImpl: typeof fetch = async (input, init) => {
			const recorded = await world.fetchImpl(input, init);
			if (init?.method !== "GET") return recorded;
			const { secret } = z
				.object({ secret: z.record(z.string(), z.unknown()) })
				.parse(await recorded.json());
			return Response.json({ secret: { ...secret, secretMetadata: [] } });
		};
		await expect(
			createInfisicalRelaySetupWriter(binding, { fetch: fetchImpl })(
				{ clientId: "owner-client", clientSecret: "fixture-client-secret" },
				new Map([["HOBO_CI_CONFIG_JSON", VALUE]]),
			),
		).rejects.toMatchObject({
			code: "ownership-unproven",
			written: [],
			remedy: expect.stringMatching(
				/unchanged: HOBO_CI_CONFIG_JSON\. Add the metadata managed-by=hobo/u,
			),
		});
		expect(sent()).toEqual([
			"POST /api/v1/auth/universal-auth/login",
			expect.stringMatching(/^GET /u),
			"POST /api/v1/auth/token/revoke",
		]);
		expectContract(world);
	});

	it("names the entries it wrote before a later one was refused", async () => {
		const { world } = store();
		const fetchImpl: typeof fetch = async (input, init) => {
			if (!String(input).includes("/secrets/HOBO_CI_PUBLIC_URL"))
				return world.fetchImpl(input, init);
			return Response.json({}, { status: init?.method === "GET" ? 404 : 403 });
		};
		await expect(
			createInfisicalRelaySetupWriter(binding, { fetch: fetchImpl })(
				{ clientId: "owner-client", clientSecret: "fixture-client-secret" },
				new Map([
					["HOBO_CI_CONFIG_JSON", VALUE],
					["HOBO_CI_PUBLIC_URL", "https://relay.example"],
				]),
			),
		).rejects.toMatchObject({
			code: "writer-refused",
			written: ["HOBO_CI_CONFIG_JSON"],
		});
	});

	it("keeps an unconfirmed write separate from the entries it wrote", async () => {
		const { world, sent } = store();
		const fetchImpl: typeof fetch = async (input, init) => {
			const response = await world.fetchImpl(input, init);
			if (init?.method === "PATCH") throw new Error("reply lost");
			return response;
		};
		await expect(
			createInfisicalRelaySetupWriter(binding, { fetch: fetchImpl })(
				{ clientId: "owner-client", clientSecret: "fixture-client-secret" },
				new Map([["HOBO_CI_CONFIG_JSON", VALUE]]),
			),
		).rejects.toMatchObject({
			code: "store-unavailable",
			written: [],
			uncertainEntry: "HOBO_CI_CONFIG_JSON",
		});
		expect(sent().at(-1)).toBe("POST /api/v1/auth/token/revoke");
		expectContract(world);
	});

	it("fails closed when the store does not confirm the writer token revoke", async () => {
		const { world, sent } = store();
		const fetchImpl: typeof fetch = async (input, init) => {
			const recorded = await world.fetchImpl(input, init);
			return new URL(new Request(input).url).pathname ===
				"/api/v1/auth/token/revoke"
				? Response.json({ message: "not found" }, { status: 404 })
				: recorded;
		};
		await expect(
			createInfisicalRelaySetupWriter(binding, { fetch: fetchImpl })(
				{ clientId: "owner-client", clientSecret: "fixture-client-secret" },
				new Map([["HOBO_CI_CONFIG_JSON", VALUE]]),
			),
		).rejects.toMatchObject({ code: "revocation-unconfirmed" });
		expect(sent()).toEqual([
			"POST /api/v1/auth/universal-auth/login",
			expect.stringMatching(
				/^GET \/api\/v4\/secrets\/HOBO_CI_CONFIG_JSON.*viewSecretValue=false/u,
			),
			"POST /api/v4/secrets/HOBO_CI_CONFIG_JSON",
			expect.stringMatching(
				/^GET \/api\/v4\/secrets\/HOBO_CI_CONFIG_JSON.*viewSecretValue=false/u,
			),
			"PATCH /api/v4/secrets/HOBO_CI_CONFIG_JSON",
			"POST /api/v1/auth/token/revoke",
		]);
		expectContract(world);
	});

	it("reports a refused writer by code, never by value, and writes nothing", async () => {
		const { world, sent } = store();
		const error = await createInfisicalRelaySetupWriter(binding, {
			fetch: world.fetchImpl,
		})(
			{ clientId: "owner-client", clientSecret: "revoked-client-secret" },
			new Map([["HOBO_CI_CONFIG_JSON", VALUE]]),
		).catch((caught: Error) => caught);
		expect(error).toBeInstanceOf(RelaySetupWriteError);
		expect(error).toMatchObject({ code: "writer-refused" });
		const rendered = `${error?.message} ${error?.stack} ${JSON.stringify(error)}`;
		expect(rendered).not.toContain("revoked-client-secret");
		expect(rendered).not.toContain(VALUE);
		expect(sent()).toEqual(["POST /api/v1/auth/universal-auth/login"]);
		expectContract(world);
	});
});
