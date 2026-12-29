import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFixtureSession, loadSession } from "@hobo/commands";
import {
	createInMemoryKms,
	type JwtSvidClaims,
	JwtSvidIssuer,
} from "@hobo/identity-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadHoboProfile, profilePath } from "../src/hobo-profile.js";
import { createBrokerAwareLoginCommand } from "../src/index.js";
import type { JsonObject, JsonValue } from "../src/json.js";
import { verifyProfileToken } from "../src/oidc-device-grant.js";

// `hobo login` device-code grant (RFC 8628) against an in-test fake issuer:
// discovery + device endpoint + token endpoint + JWKS all served through the
// INJECTED fetch — no network, no real timers (injected sleep/clock seam).
// The fixture session stays the offline default when no issuer is configured;
// once an issuer IS configured every failure is typed and fail-closed.
// The grant's own protocol cases (slow_down, expiry, discovery and metadata
// refusals) are in oidc-device-grant.test.ts; this file keeps what the command
// adds: the session it persists, one typed refusal that writes nothing, the
// audience it verifies against, and refusing without a fetch.

const ISSUER = "https://issuer.test";
const NOW_MS = 1_754_000_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);

// Real RSA key material via @hobo/identity's in-memory KMS (read-only reuse).
const kms = createInMemoryKms();
kms.generateRsaKey("kid-1");
const issuer = new JwtSvidIssuer({
	issuerUrl: ISSUER,
	kms,
	activeKeyId: "kid-1",
	jwksKeyIds: ["kid-1"],
});

function svidClaims(overrides: Partial<JwtSvidClaims> = {}): JwtSvidClaims {
	return {
		sub: "user:tyler",
		aud: "hobo-cli",
		tenant: "acme",
		parentPrincipal: { kind: "user", id: "user:tyler" },
		codeVersion: { digest: "sha256:abc", version: "1.0.0" },
		scope: [],
		iat: NOW_SEC,
		nbf: NOW_SEC - 10,
		exp: NOW_SEC + 3600,
		...overrides,
	};
}

function jsonResponse(status: number, body: JsonValue): Response {
	// SAFETY: assertion required at this I/O or test boundary.
	return {
		ok: status >= 200 && status < 300,
		status,
		json: async () => body,
	} as Response;
}

interface FakeIssuerOptions {
	readonly expectedClient?: string;
	/** Scripted token-endpoint responses, consumed one per poll. */
	readonly tokenResponses: readonly Response[];
	readonly discoveryOverride?: JsonObject | "unreachable";
	readonly deviceOverride?: JsonObject;
}

function createFakeIssuerFetch(options: FakeIssuerOptions) {
	const tokenQueue = [...options.tokenResponses];
	const requests: string[] = [];
	// SAFETY: assertion required at this I/O or test boundary.
	const fetchImpl = (async (input: JsonValue, init?: { body?: unknown }) => {
		const url = String(input);
		requests.push(url);
		if (url === `${ISSUER}/device` || url === `${ISSUER}/token`)
			expect(new URLSearchParams(String(init?.body)).get("client_id")).toBe(
				options.expectedClient ?? "hobo-cli",
			);
		if (url === `${ISSUER}/.well-known/openid-configuration`) {
			if (options.discoveryOverride === "unreachable") {
				throw new Error("ECONNREFUSED");
			}
			return jsonResponse(
				200,
				options.discoveryOverride ?? {
					...issuer.discovery(),
					device_authorization_endpoint: `${ISSUER}/device`,
					token_endpoint: `${ISSUER}/token`,
				},
			);
		}
		if (url === `${ISSUER}/device`) {
			return jsonResponse(200, {
				device_code: "dev-1",
				user_code: "ABCD-1234",
				verification_uri: `${ISSUER}/activate`,
				expires_in: 300,
				interval: 5,
				...options.deviceOverride,
			});
		}
		if (url === `${ISSUER}/token`) {
			expect(String(init?.body)).toContain(
				"urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code",
			);
			expect(String(init?.body)).toContain("device_code=dev-1");
			const next = tokenQueue.shift();
			if (!next) throw new Error("token endpoint polled more than scripted");
			return next;
		}
		if (url === `${ISSUER}/.well-known/jwks.json`) {
			return jsonResponse(200, issuer.jwks());
		}
		throw new Error(`unexpected fetch to ${url}`);
	}) as typeof fetch;
	return { fetchImpl, requests };
}

let home: string;
let cwd: string;
let clockMs: number;
let sleeps: number[];
let progress: string[];

beforeEach(async () => {
	home = await mkdtemp(path.join(tmpdir(), "hobo-login-home-"));
	cwd = await mkdtemp(path.join(tmpdir(), "hobo-login-cwd-"));
	clockMs = NOW_MS;
	sleeps = [];
	progress = [];
});

afterEach(async () => {
	await rm(home, { recursive: true, force: true });
	await rm(cwd, { recursive: true, force: true });
});

function seams() {
	return {
		now: () => clockMs,
		// No real timers: the fake sleep records the wait and advances the clock.
		sleep: async (ms: number) => {
			sleeps.push(ms);
			clockMs += ms;
		},
	};
}

function runInput(args: string[] = [], relay?: string) {
	// SAFETY: assertion required at this I/O or test boundary.
	return {
		args,
		verb: "login",
		context: { cwd, projectDir: cwd },
		flags: { home, cwd, relay },
		emitProgress: (message: string) => progress.push(message),
	} as never;
}

describe("hobo login — no issuer configured (offline default)", () => {
	it("mints the unchanged deterministic fixture session", async () => {
		const command = createBrokerAwareLoginCommand({ env: {}, persist: false });
		const result = await command.run(runInput());
		expect(result.ok).toBe(true);
		// SAFETY: assertion required at this I/O or test boundary.
		const data = result.data as JsonObject;
		expect(data.authMethod).toBe("fixture");
		expect(data.token).toBeUndefined();
		expect(JSON.stringify(result)).not.toContain(createFixtureSession().token);
		expect(
			JSON.parse(readFileSync(path.join(home, "profile.json"), "utf8")).session
				.token,
		).toBe(createFixtureSession().token);
		expect(data.tenant).toBe("hobo-dev");
	});
});

describe("hobo login — device-code grant (issuer configured)", () => {
	const env = { HOBO_OIDC_ISSUER: ISSUER };

	it("keeps a verified profile reusable through an invalid issuer change", async () => {
		clockMs = Date.now();
		const now = Math.floor(clockMs / 1000);
		const jwt = await issuer.signJwtSvid(
			svidClaims({ iat: now, nbf: now - 10, exp: now + 3600 }),
		);
		const { fetchImpl, requests } = createFakeIssuerFetch({
			tokenResponses: [jsonResponse(200, { access_token: jwt })],
		});
		const login = (url: string) =>
			createBrokerAwareLoginCommand({
				env: { HOBO_OIDC_ISSUER: url },
				fetchImpl,
				...seams(),
			}).run(runInput());
		expect((await login(ISSUER)).ok).toBe(true);
		const previous = readFileSync(profilePath(home));
		const count = requests.length;
		progress = [];
		for (const url of [
			"http://issuer.test",
			"https://user:example@issuer.test",
			"https://issuer.test#invalid",
		]) {
			const denied = await login(url);
			expect(denied).toMatchObject({
				ok: false,
				code: "HOBO_LOGIN_PROVIDER_CONFIG_INVALID",
			});
			expect(JSON.stringify(denied)).not.toContain(url);
		}
		expect(progress).toEqual([]);
		expect(requests).toHaveLength(count);
		expect(previous.equals(readFileSync(profilePath(home)))).toBe(true);
		const session = loadHoboProfile(home)?.session;
		if (!session) throw new Error("saved session missing");
		expect(
			await verifyProfileToken(
				{ issuer: ISSUER, clientId: "hobo-cli", audience: "hobo-cli" },
				session,
				fetchImpl,
			),
		).toBe(true);
	});

	it.each([
		{ sub: "unknown" },
		{ sub: "" },
		{ tenant: "" },
		{ parentPrincipal: { kind: "user", id: "" } },
	])(
		"refuses unusable verified claims without replacing the profile",
		async (override) => {
			const signingInput = [
				{ alg: "RS256", kid: "kid-1" },
				{ ...svidClaims(), iss: ISSUER, ...override },
			]
				.map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
				.join(".");
			const jwt =
				signingInput +
				"." +
				kms.sign("kid-1", signingInput).toString("base64url");
			const { fetchImpl } = createFakeIssuerFetch({
				tokenResponses: [jsonResponse(200, { access_token: jwt })],
			});
			const command = createBrokerAwareLoginCommand({
				env,
				fetchImpl,
				...seams(),
			});
			expect(await command.run(runInput())).toMatchObject({
				ok: false,
				code: "HOBO_OIDC_TOKEN_INVALID",
			});
			expect(existsSync(profilePath(home))).toBe(false);
			expect(await loadSession(cwd)).toBeNull();
		},
	);

	it("runs discovery -> device auth -> polling -> JWKS-verified session", async () => {
		const jwt = await issuer.signJwtSvid(svidClaims());
		const { fetchImpl, requests } = createFakeIssuerFetch({
			tokenResponses: [
				jsonResponse(400, { error: "authorization_pending" }),
				jsonResponse(200, { access_token: jwt }),
			],
		});
		const command = createBrokerAwareLoginCommand({
			env,
			fetchImpl,
			persist: false,
			...seams(),
		});
		const result = await command.run(runInput());
		expect(result.ok).toBe(true);
		// SAFETY: assertion required at this I/O or test boundary.
		const data = result.data as JsonObject;
		expect(data.authMethod).toBe("device-code");
		expect(data.issuer).toBe(ISSUER);
		expect(JSON.stringify(data)).not.toContain(jwt);
		expect(data.tenant).toBe("acme");
		expect(data.principal).toEqual({ kind: "user", id: "user:tyler" });
		// The user was told where to approve the device.
		expect(progress.join("\n")).toContain("ABCD-1234");
		expect(progress.join("\n")).toContain(`${ISSUER}/activate`);
		// The verified JWT (not a fixture token) is persisted in the profile.
		const profile = JSON.parse(
			readFileSync(path.join(home, "profile.json"), "utf8"),
		);
		expect(profile.session.token).toBe(jwt);
		expect(profile.session.tenant).toBe("acme");
		// The command handed its sleep seam to the grant: one interval before
		// the first poll, one after authorization_pending.
		expect(sleeps).toEqual([5000, 5000]);
		// Full RFC 8628 leg order through the injected fetch only.
		expect(requests).toEqual([
			`${ISSUER}/.well-known/openid-configuration`,
			`${ISSUER}/device`,
			`${ISSUER}/token`,
			`${ISSUER}/token`,
			`${ISSUER}/.well-known/jwks.json`,
		]);
	});

	it("saves the issuer with the account in the project session", async () => {
		const { fetchImpl } = createFakeIssuerFetch({
			tokenResponses: [
				jsonResponse(200, {
					access_token: await issuer.signJwtSvid(svidClaims()),
				}),
			],
		});
		await createBrokerAwareLoginCommand({ env, fetchImpl, ...seams() }).run(
			runInput(),
		);
		expect(await loadSession(cwd)).toMatchObject({
			issuer: ISSUER,
			tenant: "acme",
			principal: { id: "user:tyler" },
		});
	});

	it.each(["machine-account:uid:1000", "subject:erased", "user:anonymous"])(
		"refuses the reserved account name %s",
		async (id) => {
			const token = await issuer.signJwtSvid({
				...svidClaims(),
				parentPrincipal: { kind: "user", id },
			});
			const { fetchImpl } = createFakeIssuerFetch({
				tokenResponses: [jsonResponse(200, { access_token: token })],
			});
			expect(
				await createBrokerAwareLoginCommand({ env, fetchImpl, ...seams() }).run(
					runInput(),
				),
			).toMatchObject({ ok: false, code: "HOBO_OIDC_SUBJECT_RESERVED" });
			expect(await loadSession(cwd)).toBeNull();
		},
	);

	it("accepts a verified token without nbf, which OIDC issuers may omit", async () => {
		const { nbf: _nbf, ...claims } = svidClaims();
		const signingInput = [
			{ alg: "RS256", kid: "kid-1" },
			{ ...claims, iss: ISSUER },
		]
			.map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
			.join(".");
		const jwt = `${signingInput}.${kms.sign("kid-1", signingInput).toString("base64url")}`;
		const { fetchImpl } = createFakeIssuerFetch({
			tokenResponses: [jsonResponse(200, { access_token: jwt })],
		});
		const command = createBrokerAwareLoginCommand({
			env,
			fetchImpl,
			persist: false,
			...seams(),
		});
		expect(await command.run(runInput())).toMatchObject({
			ok: true,
			data: { authMethod: "device-code", tenant: "acme" },
		});
	});

	it("access_denied is a typed failure with remediation (no fixture fallback)", async () => {
		const { fetchImpl } = createFakeIssuerFetch({
			tokenResponses: [jsonResponse(400, { error: "access_denied" })],
		});
		const command = createBrokerAwareLoginCommand({
			env,
			fetchImpl,
			persist: false,
			...seams(),
		});
		const result = await command.run(runInput());
		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_OIDC_ACCESS_DENIED");
		expect(result.remediation?.length).toBeGreaterThan(0);
		// Fail-closed: no session token minted, no profile written.
		// SAFETY: assertion required at this I/O or test boundary.
		expect((result.data as JsonObject).token).toBeUndefined();
		expect(existsSync(path.join(home, "profile.json"))).toBe(false);
	});

	it("a minted token that fails JWKS verification is rejected (wrong audience)", async () => {
		const jwt = await issuer.signJwtSvid(svidClaims({ aud: "someone-else" }));
		const { fetchImpl } = createFakeIssuerFetch({
			tokenResponses: [jsonResponse(200, { access_token: jwt })],
		});
		const command = createBrokerAwareLoginCommand({
			env,
			fetchImpl,
			persist: false,
			...seams(),
		});
		const result = await command.run(runInput());
		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_OIDC_TOKEN_INVALID");
		expect(result.remediation?.length).toBeGreaterThan(0);
	});

	it("issuer configured without an injected fetch fails closed (never fixture)", async () => {
		const command = createBrokerAwareLoginCommand({
			env,
			persist: false,
			...seams(),
		});
		const result = await command.run(runInput());
		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_OIDC_NO_FETCH");
	});
});

describe("named identity providers", () => {
	const providers = ["google", "github", "claude", "chatgpt"];
	const clients = JSON.stringify(
		Object.fromEntries(providers.map((name) => [name, `public-${name}`])),
	);
	const env = { HOBO_OIDC_ISSUER: ISSUER, HOBO_OIDC_PROVIDER_CLIENTS: clients };
	it.each(providers)(
		"selects only the %s client and preserves the HoBo audience",
		async (name) => {
			const jwt = await issuer.signJwtSvid(svidClaims());
			const { fetchImpl, requests } = createFakeIssuerFetch({
				expectedClient: `public-${name}`,
				tokenResponses: [jsonResponse(200, { access_token: jwt })],
			});
			const command = createBrokerAwareLoginCommand({
				env,
				fetchImpl,
				persist: false,
				...seams(),
			});
			const result = await command.run(runInput([name]));
			expect(result).toMatchObject({
				ok: true,
				data: { provider: name, issuer: ISSUER, authMethod: "device-code" },
			});
			expect(requests).toHaveLength(4);
			expect(JSON.stringify(result)).not.toContain(jwt);
		},
	);
	it("presents configured choices without issuing a grant or replacing the profile", async () => {
		const { fetchImpl, requests } = createFakeIssuerFetch({
			tokenResponses: [],
		});
		const command = createBrokerAwareLoginCommand({
			env,
			fetchImpl,
			...seams(),
		});
		expect(await command.run(runInput(["providers"]))).toMatchObject({
			ok: true,
			data: { providers },
		});
		expect(await command.run(runInput())).toMatchObject({
			ok: false,
			code: "HOBO_LOGIN_PROVIDER_REQUIRED",
			data: { providers },
		});
		for (const args of [
			["unknown"],
			["github", "google"],
			["https://unknown.invalid"],
			["constructor"],
		])
			expect(await command.run(runInput(args))).toMatchObject({
				ok: false,
				code: "HOBO_LOGIN_PROVIDER_UNAVAILABLE",
			});
		expect(
			await command.run(runInput(["github"], "https://example.com")),
		).toMatchObject({ ok: false, code: "HOBO_LOGIN_PROVIDER_CONFLICT" });
		expect(requests).toEqual([]);
		expect(existsSync(path.join(home, "profile.json"))).toBe(false);
	});
	it.each([
		"{}",
		"null",
		"invalid",
		'{"github":"duplicate","google":"duplicate"}',
		'{"github":"bad value"}',
	])(
		"rejects invalid client settings without fixture fallback",
		async (raw) => {
			const command = createBrokerAwareLoginCommand({
				env: { ...env, HOBO_OIDC_PROVIDER_CLIENTS: raw },
			});
			expect(await command.run(runInput())).toMatchObject({
				ok: false,
				code: "HOBO_LOGIN_PROVIDER_CONFIG_INVALID",
			});
		},
	);
	it("never silently substitutes another provider on denial", async () => {
		const { fetchImpl, requests } = createFakeIssuerFetch({
			expectedClient: "public-google",
			tokenResponses: [jsonResponse(400, { error: "access_denied" })],
		});
		const command = createBrokerAwareLoginCommand({
			env,
			fetchImpl,
			...seams(),
		});
		expect(await command.run(runInput(["google"]))).toMatchObject({
			ok: false,
			code: "HOBO_OIDC_ACCESS_DENIED",
		});
		expect(requests).toHaveLength(3);
	});
});
