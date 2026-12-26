import type { JsonValue } from "@bufbuild/protobuf";
import type { HttpTransport, TransportRequest } from "@hobo/core";
import type { PactDocument } from "@hobo/testing-contract-harness";
import {
	type ChaosFault,
	type ChaosInjection,
	fetchFromTransport,
	type PactLifecycle,
	pactBackedTransport,
} from "@hobo/testing-core";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	createInfisicalClient,
	type InfisicalAuth,
	type InfisicalClient,
	InfisicalError,
	type InfisicalErrorCode,
	oidcAuth,
	parseInfisicalBinding,
} from "../src/index.js";
import {
	loadInfisicalPact,
	type PactReplay,
	pactReplays,
	stateLifecycle,
} from "./support/pact-world.js";

const SITE = "https://infisical.example.test";
const IDENTITY = "relay-identity";
const JWT = "fixture-header.fixture-payload.fixture-signature";
const scope = {
	projectId: "proj-1",
	environment: "prod",
	secretPath: "/hobo-ci-relay",
};
const ownerSetup = { ...scope, secretPath: "/owner-setup" };
const deployScope = {
	projectId: "proj-deploy",
	environment: "prod",
	secretPath: "/",
};
const LIST = `GET /api/v4/secrets?projectId=proj-1&environment=prod&secretPath=%2Fhobo-ci-relay&viewSecretValue=true&recursive=false&expandSecretReferences=false&includeImports=false`;
const MEMBERSHIPS =
	"/api/v1/projects/proj-1/memberships/identities?limit=100&offset=0";
const owner: InfisicalAuth = {
	method: "universal-auth",
	clientId: "owner-client",
	clientSecret: "fixture-client-secret",
};

let apiPact: PactDocument;
const replays = pactReplays(() => apiPact);
let clock: number;
let sleeps: number[];
let jwtCalls: number;

beforeAll(async () => {
	apiPact = await loadInfisicalPact("InfisicalApi");
});

beforeEach(() => {
	clock = 1_000_000;
	sleeps = [];
	jwtCalls = 0;
});

afterEach(() => replays.assertHonoured());

type Options = Readonly<{
	auth?: InfisicalAuth;
	retry?: Parameters<typeof createInfisicalClient>[0]["retry"];
	binding?: Readonly<{
		projectId: string;
		environment: string;
		secretPath: string;
	}>;
	faults?: readonly ChaosInjection[];
	lifecycle?: PactLifecycle;
	wrap?: (transport: HttpTransport) => HttpTransport;
}>;

function relayAuth(): InfisicalAuth {
	return oidcAuth({
		identityId: IDENTITY,
		jwt: async () => {
			jwtCalls++;
			return JWT;
		},
	});
}

function open(options: Options = {}): PactReplay & { client: InfisicalClient } {
	const replay = replays.open(options);
	return {
		...replay,
		client: createInfisicalClient({
			binding: parseInfisicalBinding({
				siteUrl: SITE,
				...(options.binding ?? scope),
			}),
			auth: options.auth ?? relayAuth(),
			fetch: replay.fetch,
			now: () => clock,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
			retry: options.retry ?? {},
		}),
	};
}

function pathOf(request: TransportRequest): string {
	const url = new URL(request.url);
	return `${url.pathname}${url.search}`;
}

function logins(replay: PactReplay): number {
	return replay.chaos.calls.filter((request) =>
		pathOf(request).endsWith("/login"),
	).length;
}

function replacing(
	matches: (path: string) => boolean,
	status: number,
	body: () => JsonValue,
): (transport: HttpTransport) => HttpTransport {
	return (inner) => async (request) => {
		const answer = await inner(request);
		if (!matches(pathOf(request))) return answer;
		return {
			status,
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body()),
		};
	};
}

async function caught(promise: Promise<unknown>): Promise<InfisicalError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof InfisicalError) return error;
		throw error;
	}
	throw new Error("expected an InfisicalError");
}

function membership(
	identityId: string,
	projectId: string | null = "proj-1",
): JsonValue {
	return {
		identityId,
		roles: [{ role: "viewer" }],
		identity: { id: identityId, projectId },
	};
}

describe("OIDC login and reads", () => {
	it("logs in with the workload JWT and lists the folder in one request", async () => {
		const replay = open();
		const secrets = await replay.client.listSecrets();
		expect(
			Object.fromEntries(secrets.map((s) => [s.secretKey, s.value])),
		).toEqual({ HOBO_CI_PUBLIC_URL: "https://ci.example.com" });
		const [login, list] = replay.chaos.calls;
		expect(list && pathOf(list)).toBe(LIST.slice("GET ".length));
		expect(list?.headers?.authorization).toBe("Bearer fixture-access-token");
		expect(login && pathOf(login)).toBe("/api/v1/auth/oidc-auth/login");
		expect(JSON.parse(login?.body ?? "null")).toEqual({
			identityId: IDENTITY,
			jwt: JWT,
		});
		expect(replay.chaos.calls).toHaveLength(2);
	});

	it("caches the access token until shortly before it expires", async () => {
		const replay = open();
		await replay.client.listSecrets();
		clock += 7_000_000;
		await replay.client.listSecrets();
		expect(logins(replay)).toBe(1);
		clock += 140_000;
		await replay.client.listSecrets();
		expect(logins(replay)).toBe(2);
		expect(jwtCalls).toBe(2);
	});

	it("shares one login between concurrent requests", async () => {
		const replay = open();
		const c = replay.client;
		await Promise.all([c.listSecrets(), c.listSecrets(), c.listSecrets()]);
		expect(logins(replay)).toBe(1);
	});

	it("signs in again once when the server has expired the token", async () => {
		const replay = open({
			lifecycle: stateLifecycle(
				"live",
				{
					expired: {
						[LIST]:
							"list secrets with an access token Infisical has expired answers 401",
					},
				},
				{ [LIST]: "expired", "POST /api/v1/auth/oidc-auth/login": "live" },
			),
		});
		await replay.client.listSecrets();
		await replay.client.listSecrets();
		expect(logins(replay)).toBe(2);
		expect(replay.chaos.calls).toHaveLength(5);
	});

	it("gives up as unauthorized when a fresh token is refused too", async () => {
		const replay = open({
			lifecycle: stateLifecycle("expired", {
				expired: {
					[LIST]:
						"list secrets with an access token Infisical has expired answers 401",
				},
			}),
		});
		const error = await caught(replay.client.listSecrets());
		expect(error.code).toBe("unauthorized");
		expect(logins(replay)).toBe(2);
	});

	it("does not retry 403 and names it forbidden", async () => {
		const replay = open({
			lifecycle: stateLifecycle("denied", {
				denied: {
					[LIST]: "list secrets the identity's role may not read answers 403",
				},
			}),
		});
		const error = await caught(replay.client.listSecrets());
		expect(error.code).toBe("forbidden");
		expect(error.reqId).toBeUndefined();
		expect(sleeps).toEqual([]);
		expect(replay.chaos.calls).toHaveLength(2);
	});

	it("retries 429 honouring Retry-After, capped", async () => {
		const replay = open({
			retry: { maxDelayMs: 750 },
			faults: [
				{ at: 1, fault: "rate-limited" },
				{ at: 2, fault: "rate-limited" },
			],
		});
		expect(await replay.client.listSecrets()).toHaveLength(1);
		expect(sleeps).toEqual([750, 750]);
	});

	it("stops after the retry budget and reports rate-limited", async () => {
		const replay = open({
			retry: { attempts: 3 },
			faults: [1, 2, 3].map((at) => ({ at, fault: "rate-limited" as const })),
		});
		const error = await caught(replay.client.listSecrets());
		expect(error.code).toBe("rate-limited");
		expect(sleeps).toEqual([1000, 1000]);
		expect(replay.chaos.calls).toHaveLength(4);
	});

	it("retries 5xx with exponential backoff and reports unavailable", async () => {
		const replay = open({
			retry: { attempts: 4 },
			faults: [1, 2, 3, 4].map((at) => ({
				at,
				fault: "server-error" as const,
			})),
		});
		const error = await caught(replay.client.listSecrets());
		expect(error.code).toBe("unavailable");
		expect(sleeps).toEqual([250, 500, 1000]);
	});

	it("recovers when a 5xx clears within the budget", async () => {
		const replay = open({ faults: [{ at: 1, fault: "server-error" }] });
		expect((await replay.client.listSecrets()).length).toBe(1);
		expect(sleeps).toEqual([250]);
	});

	it("treats an unreachable server as unavailable", async () => {
		const replay = open({
			retry: { attempts: 2 },
			faults: [
				{ at: 0, fault: "network-error" },
				{ at: 1, fault: "network-error" },
			],
		});
		const error = await caught(replay.client.listSecrets());
		expect(error.code).toBe("unavailable");
		expect(replay.world.calls).toEqual([]);
	});

	it("refuses a login without retrying it", async () => {
		const replay = open({
			auth: oidcAuth({ identityId: "unknown-identity", jwt: async () => JWT }),
		});
		const error = await caught(replay.client.listSecrets());
		expect(error.code).toBe("login-denied");
		expect(logins(replay)).toBe(1);
		expect(replay.chaos.calls).toHaveLength(1);
	});

	it("reports a missing workload token as jwt-unavailable", async () => {
		const replay = open({
			auth: oidcAuth({
				identityId: IDENTITY,
				jwt: async () => {
					throw new Error("no x-vercel-oidc-token header");
				},
			}),
		});
		const error = await caught(replay.client.listSecrets());
		expect(error.code).toBe("jwt-unavailable");
		expect(replay.chaos.calls).toEqual([]);
	});

	it("refuses a secret whose value the identity may not view", async () => {
		const { client } = open();
		expect((await caught(client.getSecret("HIDDEN"))).code).toBe(
			"value-hidden",
		);
	});

	it("reads a named secret and an older version", async () => {
		const { client } = open();
		expect(await client.getSecret("HOBO_CI_GITHUB_APP_ID")).toMatchObject({
			value: "123456",
			version: 2,
		});
		expect(await client.getSecret("HOBO_CI_GITHUB_APP_ID", 1)).toMatchObject({
			value: "100000",
			version: 1,
		});
		expect((await caught(client.getSecret("MISSING"))).code).toBe("not-found");
		expect((await caught(client.getSecret("../x"))).code).toBe("invalid-input");
	});

	it("rejects a 2xx answer that is not the documented shape", async () => {
		const { client } = open({
			wrap: replacing(
				(path) => path.startsWith("/api/v4/secrets"),
				200,
				() => ({ secrets: [{ secretKey: 7 }] }),
			),
		});
		expect((await caught(client.listSecrets())).code).toBe("invalid-response");
	});

	it("reports the identity's recorded role for a project it is a member of", async () => {
		const { client } = open();
		expect(await client.readProjectIdentity(IDENTITY)).toEqual({
			identityId: IDENTITY,
			projectId: "proj-1",
			roles: ["viewer"],
		});
	});

	it("reports an organization identity's membership under the bound project", async () => {
		const { client } = open({
			wrap: replacing(
				(path) => path === MEMBERSHIPS,
				200,
				() => ({ identityMemberships: [membership(IDENTITY, null)] }),
			),
		});
		expect(await client.readProjectIdentity(IDENTITY)).toEqual({
			identityId: IDENTITY,
			projectId: "proj-1",
			roles: ["viewer"],
		});
	});

	it("finds the identity's membership past the first page of project identities", async () => {
		const replay = open({
			wrap: replacing(
				(path) => path === MEMBERSHIPS,
				200,
				() => ({
					identityMemberships: Array.from({ length: 100 }, (_, index) =>
						membership(`other-${index}`),
					),
				}),
			),
		});
		expect(await replay.client.readProjectIdentity(IDENTITY)).toEqual({
			identityId: IDENTITY,
			projectId: "proj-1",
			roles: ["viewer"],
		});
		expect(replay.world.calls.map((call) => call.path)).toEqual([
			"/api/v1/auth/oidc-auth/login",
			MEMBERSHIPS,
			"/api/v1/projects/proj-1/memberships/identities?limit=100&offset=100",
		]);
	});

	it("refuses to answer when the project identity list never ends", async () => {
		const full = {
			identityMemberships: Array.from({ length: 100 }, (_, index) =>
				membership(`other-${index}`),
			),
		};
		const send = vi.fn<typeof fetch>(async () => Response.json(full));
		const c = createInfisicalClient({
			binding: parseInfisicalBinding({ siteUrl: SITE, ...scope }),
			auth: { method: "access-token", accessToken: "fixture-access-token" },
			fetch: send,
		});
		expect((await caught(c.readProjectIdentity(IDENTITY))).code).toBe(
			"invalid-response",
		);
		expect(send).toHaveBeenCalledTimes(100);
	});

	it("refuses to expose another identity's membership to a valid caller", async () => {
		const { client } = open();
		expect(
			(await caught(client.readProjectIdentity("deploy-identity"))).code,
		).toBe("not-found");
	});

	it("rejects mismatched, duplicate, missing, and empty membership records", async () => {
		for (const [body, code] of [
			[{}, "invalid-response"],
			[{ identityMemberships: [membership("other-identity")] }, "not-found"],
			[
				{ identityMemberships: [membership(IDENTITY, "proj-other")] },
				"invalid-response",
			],
			[
				{
					identityMemberships: [
						{
							identityId: IDENTITY,
							roles: [{ role: "viewer" }],
							identity: { id: "other-identity", projectId: "proj-1" },
						},
					],
				},
				"invalid-response",
			],
			[
				{
					identityMemberships: [
						{
							identityId: IDENTITY,
							roles: [],
							identity: { id: IDENTITY, projectId: "proj-1" },
						},
					],
				},
				"invalid-response",
			],
			[
				{
					identityMemberships: [
						{
							identityId: IDENTITY,
							roles: [{ role: "" }],
							identity: { id: IDENTITY, projectId: "proj-1" },
						},
					],
				},
				"invalid-response",
			],
			[
				{ identityMemberships: [membership(IDENTITY), membership(IDENTITY)] },
				"invalid-response",
			],
		] satisfies [JsonValue, InfisicalErrorCode][]) {
			const { client } = open({
				wrap: replacing(
					(path) => path === MEMBERSHIPS,
					200,
					() => body,
				),
			});
			expect((await caught(client.readProjectIdentity(IDENTITY))).code).toBe(
				code,
			);
		}
	});

	it("fails closed for a project the identity is not a member of, whatever the calling token's reach", async () => {
		const { client } = open();
		const deploy = client.forBinding(
			parseInfisicalBinding({ siteUrl: SITE, ...deployScope }),
		);
		expect(await deploy.readProjectIdentity("deploy-identity")).toEqual({
			identityId: "deploy-identity",
			projectId: "proj-deploy",
			roles: ["admin"],
		});
		expect((await caught(deploy.readProjectIdentity(IDENTITY))).code).toBe(
			"not-found",
		);
		expect(
			(await caught(client.readProjectIdentity("deploy-identity"))).code,
		).toBe("not-found");
		expect(await client.readProjectIdentity(IDENTITY)).toMatchObject({
			projectId: "proj-1",
		});
	});
});

describe("writes", () => {
	const CONFIG = "/api/v4/secrets/HOBO_CI_CONFIG_JSON";

	function openWithoutConfig(options: Pick<Options, "wrap"> = {}) {
		return open({
			...options,
			auth: owner,
			binding: ownerSetup,
			lifecycle: stateLifecycle(
				"absent",
				{
					absent: {
						[`POST ${CONFIG}`]:
							"create a secret with the access token Universal Auth issued to an owner's machine",
					},
				},
				{ [`POST ${CONFIG}`]: "present" },
			),
		});
	}

	it("creates a missing secret with HoBo's mark and updates it without touching its metadata", async () => {
		const replay = openWithoutConfig();
		const c = replay.client;
		expect(
			await c.putSecret("HOBO_CI_CONFIG_JSON", "relay-config-fixture"),
		).toEqual({
			version: 1,
		});
		expect(
			await c.putSecret("HOBO_CI_CONFIG_JSON", "relay-config-fixture"),
		).toEqual({
			version: 2,
		});
		expect(replay.world.state()).toBe("present");
		const writes = replay.world.calls.filter((call) =>
			call.path.startsWith("/api/v4/"),
		);
		expect(writes.map((call) => call.method)).toEqual([
			"POST",
			"POST",
			"GET",
			"PATCH",
		]);
		expect(writes[0]?.headers?.authorization).toBe(
			"Bearer fixture-owner-token",
		);
		const content = {
			projectId: "proj-1",
			environment: "prod",
			secretPath: "/owner-setup",
			secretValue: "relay-config-fixture",
			type: "shared",
		};
		expect(writes[0]?.body).toEqual({
			...content,
			secretMetadata: [{ key: "managed-by", value: "hobo" }],
		});
		expect(writes[3]?.body).toEqual(content);
		expect(writes[2]?.path).toContain("viewSecretValue=false");
	});

	it("finishes a write whose create was applied but whose answer was lost", async () => {
		let lost = false;
		const replay = openWithoutConfig({
			wrap: (inner) => async (request) => {
				const answer = await inner(request);
				if (
					request.method !== "POST" ||
					lost ||
					!pathOf(request).endsWith(CONFIG)
				)
					return answer;
				lost = true;
				throw new Error("connection reset");
			},
		});
		const put = () =>
			replay.client.putSecret("HOBO_CI_CONFIG_JSON", "relay-config-fixture");
		expect((await caught(put())).code).toBe("write-uncertain");
		expect(await put()).toEqual({ version: 2 });
	});

	it("leaves a secret the owner made alone and says how to hand it over", async () => {
		const { client, world } = open();
		const error = await caught(
			client.putSecret("OWNER_MADE_SECRET", "fixture-value"),
		);
		expect(error.code).toBe("ownership-unproven");
		expect(error.message).toContain("OWNER_MADE_SECRET");
		expect(error.message).toContain("managed-by=hobo");
		expect(world.calls.map((call) => call.method)).not.toContain("PATCH");
	});

	it("names the missing permission when it may not see whose secret it is", async () => {
		const { client, world } = open();
		const error = await caught(
			client.putSecret("UNDESCRIBED_SECRET", "fixture-value"),
		);
		expect(error).toMatchObject({ code: "ownership-unproven", status: 403 });
		expect(error.message).toContain("Describe Secret");
		expect(world.calls.map((call) => call.method)).not.toContain("PATCH");
	});

	it("names every entry it may not write in one refusal, before any write", async () => {
		const { client, world } = open();
		const error = await caught(
			client.proveWritable([
				"HOBO_CI_GITHUB_APP_ID",
				"OWNER_MADE_SECRET",
				"MISSING",
				"UNDESCRIBED_SECRET",
			]),
		);
		expect(error.code).toBe("ownership-unproven");
		expect(error.message).toMatch(
			/unchanged: OWNER_MADE_SECRET\..*unchanged: UNDESCRIBED_SECRET\./u,
		);
		expect(error.message).not.toMatch(/HOBO_CI_GITHUB_APP_ID|MISSING/u);
		await client.proveWritable(["HOBO_CI_GITHUB_APP_ID", "MISSING"]);
		expect(
			world.calls
				.filter((call) => !call.path.endsWith("/login"))
				.map((call) => call.method),
		).toEqual(Array.from({ length: 6 }, () => "GET"));
	});

	it("reports a create Infisical rejects for another reason as rejected", async () => {
		const { client } = open();
		expect(
			await caught(client.putSecret("MISSING", "fixture-value")),
		).toMatchObject({ code: "rejected", status: 400 });
	});

	it("is refused for a read-only identity", async () => {
		const { client } = open();
		expect(
			(await caught(client.putSecret("READ_ONLY_DENIED", "fixture-value")))
				.code,
		).toBe("forbidden");
	});

	it("reports a secret-protection approval instead of claiming success", async () => {
		const { client } = open();
		expect(
			(await caught(client.putSecret("PROTECTED_SECRET", "fixture-value")))
				.code,
		).toBe("approval-required");
	});

	it("accepts an access token the Infisical CLI already issued", async () => {
		const replay = open({
			auth: { method: "access-token", accessToken: "fixture-access-token" },
		});
		expect(
			await replay.client.putSecret("HOBO_CI_GITHUB_APP_ID", "123456"),
		).toEqual({
			version: 2,
		});
		expect(logins(replay)).toBe(0);
	});
});

describe("a one-use writer session", () => {
	const UA_LOGIN = "POST /api/v1/auth/universal-auth/login";
	const writer: InfisicalAuth = {
		method: "universal-auth",
		clientId: "writer-client",
		clientSecret: "fixture-one-use-secret",
	};

	function oneUse() {
		return open({
			auth: writer,
			lifecycle: stateLifecycle(
				"unused",
				{
					spent: {
						[UA_LOGIN]:
							"Universal Auth login is refused once the one-use client secret is spent",
					},
				},
				{ [UA_LOGIN]: "spent" },
			),
		});
	}

	it("signs in once, writes to two projects on that login, and cannot read back", async () => {
		const replay = oneUse();
		const runtime = replay.client;
		const { expiresAtMs } = await runtime.signIn();
		expect(expiresAtMs).toBe(clock + 7200 * 1000);
		const deploy = runtime.forBinding(
			parseInfisicalBinding({ siteUrl: SITE, ...deployScope }),
		);
		expect(await runtime.putSecret("HOBO_CI_GITHUB_APP_ID", "123456")).toEqual({
			version: 2,
		});
		expect(
			await deploy.putSecret("VERCEL_PROJECT_ID", "fixture-vercel-project"),
		).toEqual({ version: 2 });
		expect(logins(replay)).toBe(1);
		expect((await caught(runtime.listSecretNames())).code).toBe("forbidden");
	});

	it("revokes the token for every bound client, and the spent secret cannot sign in again", async () => {
		const replay = oneUse();
		const runtime = replay.client;
		const deploy = runtime.forBinding(
			parseInfisicalBinding({ siteUrl: SITE, ...deployScope }),
		);
		await runtime.signIn();
		await deploy.revoke();
		const revoke = replay.world.calls.find(
			(call) => call.path === "/api/v1/auth/token/revoke",
		);
		expect(revoke?.body).toEqual({ accessToken: "fixture-writer-token" });
		expect(
			(await caught(runtime.putSecret("HOBO_CI_GITHUB_APP_ID", "123456"))).code,
		).toBe("login-denied");
		expect(logins(replay)).toBe(2);
	});

	it("keeps the token after a refused revoke and revokes it on the next attempt", async () => {
		let refusals = 1;
		const replay = open({
			auth: writer,
			wrap: (inner) => async (request) => {
				if (pathOf(request) !== "/api/v1/auth/token/revoke" || refusals === 0)
					return inner(request);
				refusals--;
				return {
					status: 403,
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ statusCode: 403, message: "denied" }),
				};
			},
		});
		const runtime = replay.client;
		await runtime.signIn();
		await expect(runtime.revoke()).rejects.toBeInstanceOf(InfisicalError);
		const revoked = () =>
			replay.world.calls.filter(
				(call) => call.path === "/api/v1/auth/token/revoke",
			);
		expect(revoked()).toEqual([]);
		await runtime.revoke();
		expect(revoked().map((call) => call.body)).toEqual([
			{ accessToken: "fixture-writer-token" },
		]);
		expect(
			replay.chaos.calls.filter(
				(request) => pathOf(request) === "/api/v1/auth/token/revoke",
			),
		).toHaveLength(2);
	});

	it("refuses to bind a client to another Infisical origin", () => {
		const { client } = open({ auth: writer });
		expect(() =>
			client.forBinding(
				parseInfisicalBinding({
					siteUrl: "https://elsewhere.example.com",
					...deployScope,
				}),
			),
		).toThrow(InfisicalError);
	});

	it("never revokes an access token its owner supplied", async () => {
		const replay = open({
			auth: { method: "access-token", accessToken: "fixture-access-token" },
		});
		await replay.client.revoke();
		expect(replay.chaos.calls).toEqual([]);
	});
});

describe("redaction", () => {
	it("never puts the JWT, the access token or a value in an error", async () => {
		let echo = false;
		const token = "fixture-access-token";
		const value = "https://ci.example.com";
		const { client } = open({
			wrap: (inner) => async (request) => {
				const answer = await inner(request);
				if (!echo) return answer;
				return {
					status: 400,
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						reqId: "req-1",
						message: `echo ${token} ${JWT} ${value}`,
					}),
				};
			},
		});
		expect(await client.listSecrets()).toMatchObject([{ value }]);
		echo = true;
		const errors = [
			await caught(client.listSecrets()),
			await caught(client.getSecret("HOBO_CI_PUBLIC_URL")),
		];
		for (const error of errors) {
			const rendered = `${error.message} ${String(error)} ${JSON.stringify(error)} ${error.stack}`;
			expect(rendered).not.toContain(token);
			expect(rendered).not.toContain(JWT);
			expect(rendered).not.toContain(value);
		}
	});
});

describe("secret write uncertainty", () => {
	function contractedClient(options: Options = {}) {
		return open({
			auth: { method: "access-token", accessToken: "fixture-access-token" },
			...options,
		});
	}

	const contractedWrites = [
		{
			before: ["POST", "GET"],
			method: "PATCH",
			key: "HOBO_CI_GITHUB_APP_ID",
			value: "123456",
			write: (c: InfisicalClient) =>
				c.putSecret("HOBO_CI_GITHUB_APP_ID", "123456"),
		},
		{
			before: [],
			method: "POST",
			key: "HOBO_CI_WEBHOOK_SECRET",
			value: "fixture-webhook-value",
			write: (c: InfisicalClient) =>
				c.createSecret("HOBO_CI_WEBHOOK_SECRET", "fixture-webhook-value"),
		},
	] as const;

	it("reports a write whose token or body the contract does not record", async () => {
		const world = pactBackedTransport(apiPact);
		const write = (accessToken: string, value: string) =>
			createInfisicalClient({
				binding: parseInfisicalBinding({ siteUrl: SITE, ...scope }),
				auth: { method: "access-token", accessToken },
				fetch: fetchFromTransport(world.transport),
			})
				.createSecret("HOBO_CI_GITHUB_APP_ID", value)
				.catch(() => undefined);
		await write("fixture-other-token", "123456");
		await write("fixture-access-token", "654321");
		expect(
			world.fidelityViolations().map(({ kind, method, path }) => ({
				kind,
				method,
				path,
			})),
		).toEqual([
			{
				kind: "header-mismatch",
				method: "POST",
				path: "/api/v4/secrets/HOBO_CI_GITHUB_APP_ID",
			},
			{
				kind: "body-mismatch",
				method: "POST",
				path: "/api/v4/secrets/HOBO_CI_GITHUB_APP_ID",
			},
		]);
	});

	it.each([400, 401, 403])(
		"does not expose a provider field echoing the written value on HTTP %i",
		async (status) => {
			const secret = "privateownervalue";
			const send = vi.fn<typeof fetch>(async () =>
				Response.json({ reqId: secret }, { status }),
			);
			const c = createInfisicalClient({
				binding: parseInfisicalBinding({ siteUrl: SITE, ...scope }),
				auth: { method: "access-token", accessToken: "fixture-token" },
				fetch: send,
			});
			const error = await caught(c.putSecret("KEY", secret));
			expect(
				`${error.message} ${error.stack} ${JSON.stringify(error)}`,
			).not.toContain(secret);
			expect(error.reqId).toBeUndefined();
			expect(
				send.mock.calls.filter(([, init]) => init?.method !== "GET"),
			).toHaveLength(1);
		},
	);

	it.each(
		contractedWrites.flatMap((write) =>
			(
				[
					"server-error",
					"rate-limited",
					"network-error",
					"timeout",
					"truncated-body",
					"malformed-body",
				] as const satisfies readonly ChaosFault[]
			).map((fault) => ({ ...write, fault })),
		),
	)(
		"does not replay a $method after a $fault",
		async ({ before, method, value, write, fault }) => {
			const { client: c, chaos } = contractedClient({
				faults: [{ at: before.length, fault }],
			});
			const error = await caught(write(c));
			expect(error).toMatchObject({
				code: "write-uncertain",
				retryable: false,
			});
			expect(chaos.calls.map((call) => call.method)).toEqual([
				...before,
				method,
			]);
			expect(
				`${error.message} ${error.stack} ${JSON.stringify(error)}`,
			).not.toContain(value);
		},
	);

	it.each(contractedWrites)(
		"does not replay an applied $method whose transport error quotes the request",
		async ({ before, method, key, value, write }) => {
			const { client: c, world } = contractedClient({
				wrap: (inner) => async (request) => {
					const answer = await inner(request);
					if (request.method !== method || answer.status === 400) return answer;
					throw new Error(`${request.body}`);
				},
			});
			const error = await caught(write(c));
			expect(error).toMatchObject({
				code: "write-uncertain",
				retryable: false,
			});
			expect(world.calls.map((call) => call.method)).toEqual([
				...before,
				method,
			]);
			expect(world.calls.at(-1)?.path).toBe(`/api/v4/secrets/${key}`);
			expect(
				`${error.message} ${error.stack} ${JSON.stringify(error)}`,
			).not.toContain(value);
		},
	);

	it("does not reauthenticate and replay a write after a 401", async () => {
		const replay = open({
			lifecycle: stateLifecycle("expired", {
				expired: {
					"POST /api/v4/secrets/HOBO_CI_GITHUB_APP_ID":
						"create with an access token Infisical has expired answers 401",
				},
			}),
		});
		const error = await caught(
			replay.client.putSecret("HOBO_CI_GITHUB_APP_ID", "123456"),
		);
		expect(error.code).toBe("unauthorized");
		expect(
			replay.chaos.calls.filter((request) =>
				pathOf(request).startsWith("/api/v4/"),
			),
		).toHaveLength(1);
		expect(logins(replay)).toBe(1);
	});

	it("does not replay a write after HTTP 408, which the contract does not record", async () => {
		const send = vi.fn<typeof fetch>(
			async () => new Response("{}", { status: 408 }),
		);
		const c = createInfisicalClient({
			binding: parseInfisicalBinding({ siteUrl: SITE, ...scope }),
			auth: { method: "access-token", accessToken: "fixture-token" },
			fetch: send,
		});
		expect((await caught(c.putSecret("KEY", "fixture"))).code).toBe(
			"write-uncertain",
		);
		expect(send).toHaveBeenCalledTimes(1);
	});

	it("reports a successful write receipt the contract does not allow as uncertain", async () => {
		const send = vi.fn<typeof fetch>(async () => Response.json({}));
		const c = createInfisicalClient({
			binding: parseInfisicalBinding({ siteUrl: SITE, ...scope }),
			auth: { method: "access-token", accessToken: "fixture-token" },
			fetch: send,
		});
		expect((await caught(c.putSecret("KEY", "fixture"))).code).toBe(
			"write-uncertain",
		);
		expect(send).toHaveBeenCalledTimes(1);
	});
});
