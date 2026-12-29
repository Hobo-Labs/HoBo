import {
	mkdir,
	mkdtemp,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { secretStoreLocatorPath } from "@hobo/ci-cli";
import { createInMemoryKms, JwtSvidIssuer } from "@hobo/identity-core";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	hoboSessionSource,
	type PrepareServerAccess,
	serverAccessPreparer,
} from "../src/browserless-sign-in.js";
import { upsertLoginProfile } from "../src/hobo-profile.js";
import { type JsonObject, parseJsonObject } from "../src/json.js";

const ORIGIN = "https://issuer.example";
const STORE = "https://store.example";
const PERSON = "auth0|owner-1";
const kms = createInMemoryKms();
kms.generateRsaKey("key");
const issuer = new JwtSvidIssuer({
	issuerUrl: ORIGIN,
	kms,
	activeKeyId: "key",
	jwksKeyIds: ["key"],
});

let home: string;
let sent: { method: string; path: string; body: JsonObject }[];
let ran: string[];
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "hobo-browserless-"));
	sent = [];
	ran = [];
});
afterEach(() => rm(home, { recursive: true, force: true }));

const environment = (more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
	HOME: home,
	HOBO_HOME: home,
	HOBO_SECRET_STORE: "infisical",
	INFISICAL_SITE_URL: STORE,
	HOBO_OIDC_ISSUER: ORIGIN,
	...more,
});

async function signIn(lifetime = 3600) {
	const now = Math.floor(Date.now() / 1000);
	const token = await issuer.signJwtSvid({
		sub: PERSON,
		aud: "hobo-cli",
		tenant: "acme",
		parentPrincipal: { kind: "user", id: `user:${PERSON}` },
		codeVersion: { digest: "sha256:abc", version: "1.0.0" },
		scope: [],
		iat: now - 7200,
		nbf: now - 7200,
		exp: now + lifetime,
	});
	upsertLoginProfile({
		hoboHome: home,
		principal: { kind: "user", id: `user:${PERSON}` },
		tenant: "acme",
		token,
	});
	return token;
}

const network: typeof fetch = async (input, init) => {
	const url = new URL(String(input));
	if (url.origin === ORIGIN)
		return Response.json(
			url.pathname === "/.well-known/jwks.json"
				? issuer.jwks()
				: {
						...issuer.discovery(),
						device_authorization_endpoint: `${ORIGIN}/device`,
						token_endpoint: `${ORIGIN}/token`,
					},
		);
	expect(url.origin).toBe(STORE);
	const method = init?.method ?? "GET";
	const body = init?.body ? parseJsonObject(String(init.body)) : {};
	sent.push({ method, path: url.pathname, body });
	if (url.pathname === "/api/v1/projects")
		return Response.json(
			method === "GET"
				? { projects: [] }
				: {
						project: {
							id: "server-project",
							name: body.projectName,
							environments: [{ name: "prod", slug: "prod" }],
						},
					},
		);
	if (url.pathname === "/api/v1/identities")
		return Response.json({ identity: { id: "server-identity" } });
	return Response.json({ identityMemberships: [], folders: [] });
};

const OWNER_SESSION = `h.${Buffer.from(JSON.stringify({ organizationId: "org-1" })).toString("base64url")}.synthetic-owner-session`;
const prepare = (
	env = environment(),
	more: Partial<Parameters<PrepareServerAccess>[0]> = {},
) =>
	serverAccessPreparer({
		fetch: network,
		interactive: true,
		which: async (bin) => `/usr/bin/${bin}`,
		run: async (_command, args) => {
			ran.push(args.join(" "));
			return {
				code: 0,
				stdout: args[0] === "user" ? OWNER_SESSION : "",
				stderr: "",
			};
		},
	})({ server: "server-1", projectDir: home, env, ...more });

it("gives the server settings without any credential, trusted for one person", async () => {
	const token = await signIn();
	const access = await prepare();
	expect(access).toEqual({
		ok: true,
		settings: {
			HOBO_SECRET_STORE: "infisical",
			INFISICAL_SIGN_IN: "hobo",
			INFISICAL_SITE_URL: STORE,
			INFISICAL_PROJECT_ID: "server-project",
			INFISICAL_ENVIRONMENT: "prod",
			INFISICAL_IDENTITY_ID: "server-identity",
			HOBO_OIDC_ISSUER: ORIGIN,
			HOBO_OIDC_CLIENT_ID: "hobo-cli",
			HOBO_OIDC_AUDIENCE: "hobo-cli",
		},
	});
	for (const secret of [token, OWNER_SESSION])
		expect(JSON.stringify(access)).not.toContain(secret);
	expect(
		sent.find(({ path }) => path.includes("/oidc-auth/identities/"))?.body,
	).toMatchObject({
		boundIssuer: ORIGIN,
		boundSubject: PERSON,
		boundAudiences: "hobo-cli",
	});
	expect(JSON.stringify(sent)).not.toContain(token);
	expect(ran).not.toContain("login");
});

it.each([
	["1password", /Secret Key/u],
	["bitwarden", /personal API key/u],
])(
	"refuses %s, whose sign-in would put a credential on the server",
	async (store, message) => {
		await signIn();
		expect(await prepare(environment({ HOBO_SECRET_STORE: store }))).toEqual({
			ok: false,
			message: expect.stringMatching(message),
			remediation: expect.stringMatching(/Choose Infisical/u),
		});
		expect(sent).toEqual([]);
	},
);

it("asks for a HoBo sign-in before it touches the store", async () => {
	expect(await prepare(environment({ HOBO_OIDC_ISSUER: "" }))).toMatchObject({
		ok: false,
		remediation: expect.stringContaining("HOBO_OIDC_ISSUER"),
	});
	expect(await prepare()).toMatchObject({
		ok: false,
		message: expect.stringContaining("missing or has expired"),
		remediation: expect.stringMatching(/hobo login.*hobo up/u),
	});
	await signIn(-60);
	expect(await prepare()).toMatchObject({ ok: false });
	expect([sent, ran]).toEqual([[], []]);
});

it("hands over only a session that its issuer still confirms", async () => {
	const source = hoboSessionSource(environment(), { fetch: network });
	await expect(source()).rejects.toThrow("missing or has expired");
	await signIn(-60);
	await expect(source()).rejects.toThrow("missing or has expired");
	const token = await signIn();
	expect(await source()).toBe(token);
	await expect(
		hoboSessionSource(environment({ HOBO_OIDC_AUDIENCE: "another-app" }), {
			fetch: network,
		})(),
	).rejects.toThrow("missing or has expired");
});

it("says when the issuer is the problem, not the sign-in", async () => {
	await signIn();
	await expect(
		hoboSessionSource(environment(), {
			fetch: async () => {
				throw new TypeError("fetch failed");
			},
		})(),
	).rejects.toThrow("did not answer");
	await expect(
		hoboSessionSource(
			environment({ HOBO_OIDC_ISSUER: "http://issuer.example" }),
			{ fetch: network },
		)(),
	).rejects.toThrow("does not use HTTPS");
});

it("uses the chosen home, the saved store behind a link, and a clean address", async () => {
	await signIn();
	const elsewhere = await mkdtemp(join(tmpdir(), "hobo-browserless-link-"));
	try {
		const link = join(elsewhere, "project");
		await symlink(home, link);
		const env = environment({
			HOBO_HOME: elsewhere,
			HOBO_SECRET_STORE: "",
			INFISICAL_SITE_URL: "",
		});
		const saved = secretStoreLocatorPath(await realpath(home), env);
		await mkdir(dirname(saved), { recursive: true });
		await writeFile(
			saved,
			JSON.stringify({
				HOBO_SECRET_STORE: "infisical",
				INFISICAL_SITE_URL: `${STORE}/`,
			}),
		);
		expect(await prepare(env, { projectDir: link })).toMatchObject({
			ok: false,
			message: expect.stringContaining("missing or has expired"),
		});
		expect(await prepare(env, { projectDir: link, home })).toMatchObject({
			ok: true,
			settings: { INFISICAL_SITE_URL: STORE },
		});
	} finally {
		await rm(elsewhere, { recursive: true, force: true });
	}
});

it.each([
	"http://store.example",
	"https://localhost:8080",
	"https://127.0.0.1",
	"store.example:8080",
])(
	"refuses the store address %s, which the server could not reach",
	async (address) => {
		await signIn();
		expect(
			await prepare(environment({ INFISICAL_SITE_URL: address })),
		).toMatchObject({
			ok: false,
			remediation: expect.stringContaining("INFISICAL_SITE_URL"),
		});
		expect(sent).toEqual([]);
	},
);
