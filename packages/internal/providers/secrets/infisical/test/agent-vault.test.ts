import type { PactDocument } from "@hobo/testing-contract-harness";
import type { ChaosFault } from "@hobo/testing-core";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	createInfisicalClient,
	InfisicalError,
	parseInfisicalBinding,
} from "../src/index.js";
import {
	loadInfisicalPact,
	pactReplays,
	stateLifecycle,
} from "./support/pact-world.js";

const SITE = "https://infisical.example.test";
const OWNER_TOKEN = "fixture-owner-access-token";
const PROJECT = "00000000-0000-4000-8000-000000000001";
const PROXY = "00000000-0000-4000-8000-000000000002";
const SESSION = "00000000-0000-4000-8000-000000000003";
const PROXY_TOKEN = "fixture-proxy-token";
const ROTATED_PROXY_TOKEN = "fixture-rotated-proxy-token";
const SESSION_TOKEN = "agv_fixture-session-token";
const PEM =
	"-----BEGIN CERTIFICATE-----\nMIIBfixture\n-----END CERTIFICATE-----\n";
const SERVICES_READ = `GET /api/v1/agent-vault/services?projectId=${PROJECT}&limit=100&offset=0`;
const PROXIES_READ = `GET /api/v1/agent-vault/proxies?projectId=${PROJECT}&limit=100&offset=0`;
const SESSION_SERVICES_READ = "GET /api/v1/agent-vault/session/services";

let pact: PactDocument;
const replays = pactReplays(() => pact);

beforeAll(async () => {
	pact = await loadInfisicalPact("InfisicalAgentVaultApi");
});

afterEach(() => replays.assertHonoured());

function agentVault(fetch: typeof globalThis.fetch) {
	return createInfisicalClient({
		binding: parseInfisicalBinding({
			siteUrl: SITE,
			projectId: "proj-1",
			environment: "prod",
			secretPath: "/hobo",
		}),
		auth: { method: "access-token", accessToken: OWNER_TOKEN },
		fetch,
		sleep: async () => undefined,
	}).agentVault();
}

function contracted(
	options: Parameters<typeof replays.open>[0] & { state?: string } = {},
) {
	const replay = replays.open({
		...options,
		lifecycle: stateLifecycle(options.state ?? "admin", {
			"several-hosts": {
				[SERVICES_READ]:
					"List the project's services when one covers several hosts",
			},
			"proxy-checked-in": {
				[PROXIES_READ]:
					"List the project's proxies once HoBo's proxy checks in",
			},
			"placeholder-service": {
				[SESSION_SERVICES_READ]:
					"Read what the session's services need when the agent writes a placeholder",
			},
		}),
	});
	return { ...replay, api: agentVault(replay.fetch) };
}

type Seen = Readonly<{
	method: string;
	url: URL;
	authorization: string | null;
	body: string | undefined;
}>;

function scriptedInfisical(
	answer: (seen: Seen) => Readonly<{ status: number; json?: object }>,
) {
	const seen: Seen[] = [];
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = {
			method: init?.method ?? "GET",
			url: new URL(String(input)),
			authorization: new Headers(init?.headers).get("authorization"),
			body: init?.body === undefined ? undefined : String(init.body),
		};
		seen.push(request);
		const reply = answer(request);
		return new Response(
			reply.json === undefined ? null : JSON.stringify(reply.json),
			{ status: reply.status },
		);
	};
	return { seen, api: agentVault(fetch) };
}

const proxyRecord = {
	id: PROXY,
	name: "hobo",
	description: null,
	heartbeat: null,
	isHealthy: false,
	rootCaFingerprint: null,
	rootCaExpiresAt: null,
	trafficPolicy: "service-hosts",
	allowedHosts: null,
	pollInterval: 10,
	createdAt: "2026-11-01T00:00:00.000Z",
};

describe("Infisical Agent Vault API", () => {
	it("lists Agent Vault projects with the owner's access token", async () => {
		const { world, api } = contracted();
		expect(await api.listProjects()).toEqual([{ id: PROJECT, name: "Agents" }]);
		expect(world.calls.map((call) => call.path)).toEqual([
			"/api/v1/projects?type=agent-vault&limit=100&offset=0",
		]);
		expect(world.calls[0]?.headers?.authorization).toBe(
			`Bearer ${OWNER_TOKEN}`,
		);
	});

	it("drops a project of another type, which the type filter does not allow", async () => {
		const { api } = scriptedInfisical(() => ({
			status: 200,
			json: {
				projects: [
					{ id: PROJECT, name: "Agents", type: "agent-vault", slug: "agents" },
					{ id: "other", name: "Secrets", type: "secret-manager" },
				],
			},
		}));
		expect(await api.listProjects()).toEqual([{ id: PROJECT, name: "Agents" }]);
	});

	it("reads services as names, types and lower-cased hosts", async () => {
		const { world, api } = contracted({ state: "several-hosts" });
		expect(await api.listServices(PROJECT)).toEqual([
			{
				name: "hostinger",
				type: "http",
				hosts: ["developers.hostinger.com", "*.example.com:8443"],
			},
		]);
		expect(world.calls).toHaveLength(1);
	});

	it("pages services by 100", async () => {
		const page = (offset: number) =>
			Array.from({ length: offset === 0 ? 100 : 1 }, (_, index) => ({
				id: `00000000-0000-4000-8000-${String(offset + index).padStart(12, "0")}`,
				name: `svc-${offset + index}`,
				description: null,
				type: index === 0 ? "http" : "ssh",
				hostPattern:
					index === 0 ? "Developers.Hostinger.com, *.example.com:8443" : null,
				accessBundles: [{ id: PROXY, name: "ops" }],
			}));
		const { seen, api } = scriptedInfisical((request) => ({
			status: 200,
			json: {
				services: page(Number(request.url.searchParams.get("offset"))),
			},
		}));
		const services = await api.listServices(PROJECT);
		expect(services).toHaveLength(101);
		expect(services[0]).toEqual({
			name: "svc-0",
			type: "http",
			hosts: ["developers.hostinger.com", "*.example.com:8443"],
		});
		expect(services[100]).toEqual({
			name: "svc-100",
			type: "http",
			hosts: ["developers.hostinger.com", "*.example.com:8443"],
		});
		expect(seen.map((entry) => entry.url.searchParams.get("offset"))).toEqual([
			"0",
			"100",
		]);
		expect(seen[0]?.url.searchParams.get("projectId")).toBe(PROJECT);
	});

	it("creates a service-hosts proxy and returns its first token", async () => {
		const { world, api } = contracted();
		const started = await api.createProxy(PROJECT, "hobo");
		expect(started).toEqual({
			proxy: { id: PROXY, name: "hobo", healthy: false },
			proxyToken: PROXY_TOKEN,
		});
		expect(world.calls[0]?.method).toBe("POST");
		expect(world.calls[0]?.body).toEqual({
			projectId: PROJECT,
			name: "hobo",
			description: "HoBo runs this proxy for its verbs.",
			trafficPolicy: "service-hosts",
			pollInterval: 10,
		});
	});

	it("rotates a proxy token, reads its CA, and lists proxies", async () => {
		const { world, api } = contracted({ state: "proxy-checked-in" });
		expect((await api.rotateProxyToken(PROXY)).proxyToken).toBe(
			ROTATED_PROXY_TOKEN,
		);
		expect(await api.proxyCertificateAuthority(PROXY)).toEqual({
			certificate: PEM,
			fingerprint: "AA:BB",
		});
		expect(await api.listProxies(PROJECT)).toEqual([
			{ id: PROXY, name: "hobo", healthy: true },
		]);
		expect(world.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
			`POST /api/v1/agent-vault/proxies/${PROXY}/token-auth/proxy-token`,
			`GET /api/v1/agent-vault/proxies/${PROXY}/ca`,
			PROXIES_READ,
		]);
	});

	it("creates, inspects and revokes a session", async () => {
		const { world, api } = contracted({ state: "placeholder-service" });
		const session = await api.createSession({
			projectId: PROJECT,
			services: ["hostinger"],
			ttl: "1h",
			label: "hobo",
		});
		expect(session).toEqual({
			id: SESSION,
			token: SESSION_TOKEN,
			expiresAt: "2026-11-23T01:00:00.000Z",
		});
		expect(world.calls[0]?.body).toEqual({
			projectId: PROJECT,
			services: ["hostinger"],
			ttl: "1h",
			label: "hobo",
		});
		const services = await api.sessionServices(session.token);
		expect(world.calls[1]?.headers?.authorization).toBe(
			`Bearer ${SESSION_TOKEN}`,
		);
		expect(services).toEqual([
			{
				name: "hostinger",
				type: "http",
				hosts: ["developers.hostinger.com"],
				credential: {
					type: "bearer",
					header: "Authorization",
					addedByProxy: false,
				},
				placeholders: [
					{ placeholder: "__hostinger_token__", surfaces: ["header"] },
				],
			},
		]);
		await api.revokeSession(SESSION);
		expect(`${world.calls[2]?.method} ${world.calls[2]?.path}`).toBe(
			`POST /api/v1/agent-vault/sessions/${SESSION}/revoke`,
		);
	});

	it("reports the contract's refusal by code, without quoting the project", async () => {
		const denied = "00000000-0000-4000-8000-000000000008";
		const { api } = contracted();
		const error = await api.listProxies(denied).catch((caught) => caught);
		expect(error).toBeInstanceOf(InfisicalError);
		expect(error).toMatchObject({ code: "forbidden", status: 403 });
		expect(String(error.message)).not.toContain(denied);
	});

	it("refuses malformed answers and denials that echo ids, without quoting ids or tokens", async () => {
		const denied = scriptedInfisical(() => ({
			status: 403,
			json: { message: PROJECT },
		}));
		const forbidden = await denied.api
			.listServices(PROJECT)
			.catch((error) => error);
		expect(forbidden).toBeInstanceOf(InfisicalError);
		expect(forbidden).toMatchObject({ code: "forbidden", status: 403 });
		const malformed = scriptedInfisical(() => ({
			status: 200,
			json: { proxy: proxyRecord, proxyToken: "" },
		}));
		const refused = await malformed.api
			.rotateProxyToken(PROXY)
			.catch((error) => error);
		expect(refused).toMatchObject({ code: "invalid-response" });
		for (const error of [forbidden, refused])
			for (const secret of [PROJECT, PROXY, OWNER_TOKEN, PROXY_TOKEN])
				expect(String(error.message)).not.toContain(secret);
		await expect(
			malformed.api.createSession({
				projectId: PROJECT,
				services: [],
				ttl: "1h",
				label: "hobo",
			}),
		).rejects.toMatchObject({ code: "invalid-input" });
		expect(malformed.seen).toHaveLength(1);
	});

	it.each<ChaosFault>([
		"server-error",
		"rate-limited",
		"network-error",
		"timeout",
	])(
		"does not retry a session creation that failed in transit (%s)",
		async (fault) => {
			const { chaos, api } = contracted({ faults: [{ at: 0, fault }] });
			await expect(
				api.createSession({
					projectId: PROJECT,
					services: ["hostinger"],
					ttl: "1h",
					label: "hobo",
				}),
			).rejects.toMatchObject({ code: "write-uncertain" });
			expect(chaos.calls).toHaveLength(1);
		},
	);
});
