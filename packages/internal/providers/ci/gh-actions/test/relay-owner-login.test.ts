import { randomBytes } from "node:crypto";
import type { PactLifecycle } from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
	createRelayOwnerLogin,
	RELAY_OWNER_CREDENTIALS_PATH,
	RELAY_OWNER_DEVICE_PATH,
	RELAY_OWNER_SESSION_SECONDS,
	RELAY_OWNER_SIGN_OUT_EVERYWHERE_PATH,
	RELAY_OWNER_TOKEN_PATH,
	type RelayOwnerAccount,
	RelayOwnerSignOutError,
	type RelayOwnerSignOutRefusal,
} from "../src/index.js";
import {
	loadPackagePact,
	type PactWorlds,
	pactScenario,
	pactWorlds,
	replayingFetch,
} from "./support/pact-world.js";

const ORIGIN = "https://relay.example";
const USER_TOKEN = "ghu_owner_user_token_never_leaves_the_relay";
const INSTALLATION_TOKEN = "ghs_installation_token_for_org_repo";
const GITHUB_DEVICE_CODE = "github-device-code-kept-sealed";

const account: RelayOwnerAccount = {
	accountId: "hobo-labs",
	installationIds: [10],
	scopes: ["policy:read", "repositories:write"],
	sessionsIssuedBeforeMs: 0,
};
const WRITER = {
	writer_client_id: "00000000-0000-0000-0000-000000000000",
	writer_client_secret: "synthetic-writer-secret-0000",
};

type Owner = "user" | "org-admin" | "org-member" | "stranger";
type Poll =
	| "pending"
	| "granted"
	| "pending then granted"
	| "slow down"
	| "denied"
	| "expired";

type Revocation = "revocation" | "revocation not found" | "revocation refused";

const SIGN_IN = loadPackagePact("github-relay-owner-sign-in.pact.json");
const POLL = "POST /login/oauth/access_token";
const worlds = pactWorlds();

afterEach(() => worlds.assertHonoured());

function described(prefix: string): string {
	const found = SIGN_IN.interactions.find((interaction) =>
		interaction.description.startsWith(`${prefix}: `),
	);
	if (found === undefined) throw new Error(`no interaction for ${prefix}`);
	return found.description;
}

const PENDING_THEN_GRANTED: PactLifecycle = {
	initial: "awaiting the owner",
	created: "authorized",
	creates: [],
	answers: {
		"awaiting the owner": { [POLL]: described("device poll pending") },
		authorized: { [POLL]: described("device poll granted") },
	},
	transitions: { [POLL]: "authorized" },
};

const IDENTITY = {
	user: ["owner"],
	"org-admin": ["owner", "org admin"],
	"org-member": ["owner", "org member"],
	stranger: ["stranger"],
} as const satisfies Readonly<Record<Owner, readonly string[]>>;

function stand(
	options: {
		owner?: Owner;
		poll?: Poll;
		deviceFlow?: boolean;
		account?: RelayOwnerAccount | undefined;
		store?: RelayOwnerSignOutRefusal;
		unrecorded?: string;
		revocation?: Revocation;
		worlds?: PactWorlds;
	} = {},
) {
	let now = 1_800_000_000_000;
	let configured = "account" in options ? options.account : account;
	const revoked = new Set<string>();
	let installationOwnerId = 42;
	const poll = options.poll ?? "pending";
	const open = (owner: Owner) =>
		(options.worlds ?? worlds).open(
			pactScenario(
				SIGN_IN,
				...[
					options.deviceFlow === false ? "device flow disabled" : "device flow",
					...(poll === "pending then granted"
						? ["device poll pending", "device poll granted"]
						: [`device poll ${poll}`]),
					...IDENTITY[owner],
					options.revocation ?? "revocation",
				].filter((group) => group !== options.unrecorded),
			),
			poll === "pending then granted" ? PENDING_THEN_GRANTED : undefined,
		);
	let world = open(options.owner ?? "user");
	const replayed = replayingFetch(() => world);
	const installationAccount = () =>
		options.owner === "org-admin" || options.owner === "org-member"
			? { id: 77, login: "Org", type: "Organization" }
			: { id: installationOwnerId, login: "owner", type: "User" };
	const login = createRelayOwnerLogin({
		publicOrigin: ORIGIN,
		clientId: "Iv1.relay",
		clientSecret: "client-secret",
		sealingKey: randomBytes(32),
		github: {
			request: async () => new Response(null, { status: 404 }),
			appRequest: async (path) => {
				if (path === "/app/installations/10")
					return Response.json({ account: installationAccount() });
				if (path === "/repos/Org/Repo/installation")
					return Response.json({ id: 10 });
				if (path === "/repos/Other/Repo/installation")
					return Response.json({ id: 11 });
				return new Response(null, { status: 404 });
			},
		},
		installationToken: async (id) =>
			id === 10 ? INSTALLATION_TOKEN : Promise.reject(new Error("no")),
		account: async () => configured,
		families: {
			spend: async () => "first",
			revoke: async (family) => {
				revoked.add(family);
			},
			revoked: async (family) => revoked.has(family),
		},
		signOutEverywhere: async (signedOut, writer) => {
			if (options.store !== undefined)
				throw new RelayOwnerSignOutError(options.store);
			if (
				writer.clientId !== WRITER.writer_client_id ||
				writer.clientSecret !== WRITER.writer_client_secret
			)
				throw new RelayOwnerSignOutError("writer_refused");
			const sessionsIssuedBeforeMs = Math.max(
				signedOut.sessionsIssuedBeforeMs ?? 0,
				now + 1,
			);
			configured = { ...signedOut, sessionsIssuedBeforeMs };
			return sessionsIssuedBeforeMs;
		},
		fetch: replayed.fetch,
		now: () => now,
	});
	const post = async (
		path: string,
		body: Readonly<Record<string, string>>,
		authorization?: string,
	) => {
		const response = await login.handle(
			new Request(`${ORIGIN}${path}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...(authorization !== undefined ? { authorization } : undefined),
				},
				body: JSON.stringify(body),
			}),
		);
		if (response === undefined) throw new Error(`${path} not routed`);
		const text = await response.text();
		return {
			status: response.status,
			text,
			json: z.json().parse(JSON.parse(text)),
		};
	};
	return {
		login,
		get calls() {
			return replayed.calls.map(
				(call) => `${call.method} ${call.url.origin}${call.url.pathname}`,
			);
		},
		get bodies() {
			return replayed.calls.map((call) => call.body);
		},
		post,
		world: () => world,
		revoke: (family: string) => revoked.add(family),
		advance: (ms: number) => {
			now += ms;
		},
		demote: () => {
			world = open("org-member");
			installationOwnerId = 43;
		},
	};
}

const Device = z.object({
	device_code: z.string(),
	user_code: z.string(),
	verification_uri: z.string(),
	expires_in: z.number(),
	interval: z.number(),
});
const Session = z.object({ session_token: z.string(), expires_in: z.number() });
const Credential = z.object({ token: z.string(), expires_in: z.number() });

async function signIn(relay: ReturnType<typeof stand>) {
	const device = Device.parse(
		(await relay.post(RELAY_OWNER_DEVICE_PATH, {})).json,
	);
	const token = await relay.post(RELAY_OWNER_TOKEN_PATH, {
		device_code: device.device_code,
	});
	return { device, token };
}

describe("the relay's owner sign-in", () => {
	it("hands out a sealed device code and keeps GitHub's code to itself", async () => {
		const relay = stand();
		const started = await relay.post(RELAY_OWNER_DEVICE_PATH, {});
		expect(started.status).toBe(200);
		const device = Device.parse(started.json);
		expect(device).toMatchObject({
			user_code: "ABCD-EFGH",
			verification_uri: "https://github.com/login/device",
			expires_in: 900,
			interval: 5,
		});
		expect(device.device_code).toMatch(/^[A-Za-z0-9_-]{40,1000}$/u);
		expect(started.text).not.toContain(GITHUB_DEVICE_CODE);
		expect(relay.bodies[0]).toBe("client_id=Iv1.relay");
	});

	it("binds the owner who administers the installation, then drops the user token", async () => {
		const relay = stand({ poll: "pending then granted" });
		const device = Device.parse(
			(await relay.post(RELAY_OWNER_DEVICE_PATH, {})).json,
		);
		const pending = await relay.post(RELAY_OWNER_TOKEN_PATH, {
			device_code: device.device_code,
		});
		expect(pending).toMatchObject({
			status: 400,
			json: { error: "authorization_pending" },
		});
		const signed = await relay.post(RELAY_OWNER_TOKEN_PATH, {
			device_code: device.device_code,
		});
		expect(signed.status).toBe(200);
		const session = Session.parse(signed.json);
		expect(session.expires_in).toBe(RELAY_OWNER_SESSION_SECONDS);
		expect(signed.text).not.toContain(USER_TOKEN);
		expect(relay.calls).toContain(
			"DELETE https://api.github.com/applications/Iv1.relay/token",
		);
	});

	it("binds an organization administrator, and refuses a member or a stranger", async () => {
		for (const [owner, status] of [
			["org-admin", 200],
			["org-member", 403],
			["stranger", 403],
		] as const) {
			const relay = stand({
				owner,
				poll: "granted",
			});
			const { token } = await signIn(relay);
			expect(token.status, owner).toBe(status);
			if (status === 403) expect(token.json).toEqual({ error: "not_owner" });
			expect(relay.calls).toContain(
				"DELETE https://api.github.com/applications/Iv1.relay/token",
			);
		}
	});

	it("refuses the sign-in when GitHub does not confirm the user token was revoked", async () => {
		for (const revocation of [
			"revocation not found",
			"revocation refused",
		] as const) {
			const relay = stand({ poll: "granted", revocation });
			const { token } = await signIn(relay);
			expect(token).toMatchObject({
				status: 502,
				json: { error: "github_refused" },
			});
			expect(token.text).not.toContain(USER_TOKEN);
		}
	});

	it("passes GitHub's refusals on in RFC 8628 terms", async () => {
		for (const [poll, expected] of [
			["slow down", { error: "slow_down", interval: 10 }],
			["denied", { error: "access_denied" }],
			["expired", { error: "expired_token" }],
		] as const) {
			const { token } = await signIn(stand({ poll }));
			expect(token).toMatchObject({ status: 400, json: expected });
		}
	});

	it("refuses a forged, foreign or expired device code", async () => {
		const relay = stand({ poll: "pending then granted" });
		expect(
			(
				await relay.post(RELAY_OWNER_TOKEN_PATH, {
					device_code: "A".repeat(52),
				})
			).json,
		).toEqual({ error: "invalid_request" });
		const other = stand();
		const foreign = Device.parse(
			(await other.post(RELAY_OWNER_DEVICE_PATH, {})).json,
		);
		expect(
			(
				await relay.post(RELAY_OWNER_TOKEN_PATH, {
					device_code: foreign.device_code,
				})
			).json,
		).toEqual({ error: "invalid_request" });
		const device = Device.parse(
			(await relay.post(RELAY_OWNER_DEVICE_PATH, {})).json,
		);
		relay.advance(901_000);
		expect(
			(
				await relay.post(RELAY_OWNER_TOKEN_PATH, {
					device_code: device.device_code,
				})
			).json,
		).toEqual({ error: "expired_token" });
	});

	it("says when Device Flow is off or no account is configured", async () => {
		expect(
			(await stand({ deviceFlow: false }).post(RELAY_OWNER_DEVICE_PATH, {}))
				.json,
		).toEqual({ error: "device_flow_unavailable" });
		expect(
			(await stand({ account: undefined }).post(RELAY_OWNER_DEVICE_PATH, {}))
				.json,
		).toEqual({ error: "not_configured" });
	});

	it("reports a GitHub request the pact does not record", async () => {
		const relay = stand({
			poll: "granted",
			unrecorded: "revocation",
			worlds: pactWorlds(),
		});
		await signIn(relay);
		expect(relay.world().fidelityViolations()).toMatchObject([
			{
				kind: "unmatched-path",
				method: "DELETE",
				path: "/applications/Iv1.relay/token",
			},
		]);
	});

	it("refuses browsers from other origins and other methods", async () => {
		const relay = stand();
		const foreign = await relay.login.handle(
			new Request(`${ORIGIN}${RELAY_OWNER_DEVICE_PATH}`, {
				method: "POST",
				headers: { origin: "https://attacker.example" },
			}),
		);
		expect(foreign?.status).toBe(403);
		const get = await relay.login.handle(
			new Request(`${ORIGIN}${RELAY_OWNER_DEVICE_PATH}`),
		);
		expect(get?.status).toBe(405);
		expect(
			await relay.login.handle(new Request(`${ORIGIN}/v1/other`)),
		).toBeUndefined();
	});
});

describe("credentials for a signed-in session", () => {
	async function session(owner: Owner = "user") {
		const relay = stand({ owner, poll: "granted" });
		const { token } = await signIn(relay);
		return {
			relay,
			bearer: `Bearer ${Session.parse(token.json).session_token}`,
		};
	}

	it("mints a short-lived installation token for a repository the account binds", async () => {
		const { relay, bearer } = await session();
		const answer = await relay.post(
			RELAY_OWNER_CREDENTIALS_PATH,
			{ ref: "github-app://Org/Repo", scope: "hobo ci status" },
			bearer,
		);
		expect(answer).toMatchObject({
			status: 200,
			json: { token: INSTALLATION_TOKEN, expires_in: 60 },
		});
		expect(
			(
				await relay.post(
					RELAY_OWNER_CREDENTIALS_PATH,
					{ ref: "github-app://Other/Repo", scope: "s" },
					bearer,
				)
			).json,
		).toEqual({ error: "not_bound" });
		expect(
			(
				await relay.post(
					RELAY_OWNER_CREDENTIALS_PATH,
					{ ref: "github-app://Missing/Repo", scope: "s" },
					bearer,
				)
			).json,
		).toEqual({ error: "not_bound" });
	});

	it("mints a 15-minute account credential the account API accepts, and nothing else", async () => {
		const { relay, bearer } = await session();
		const answer = await relay.post(
			RELAY_OWNER_CREDENTIALS_PATH,
			{ ref: "owner://HOBO_CI_ACCOUNT_TOKEN", scope: "hobo ci status" },
			bearer,
		);
		const credential = Credential.parse(answer.json);
		expect(credential.expires_in).toBe(900);
		expect(
			await relay.login.authenticate(`Bearer ${credential.token}`),
		).toEqual(account);
		expect(await relay.login.authenticate(bearer)).toBeUndefined();
		relay.advance(900_000);
		expect(
			await relay.login.authenticate(`Bearer ${credential.token}`),
		).toBeUndefined();
		for (const ref of [
			"owner://HOBO_CI_GITHUB_APP_PRIVATE_KEY",
			"owner://HOSTINGER_API_TOKEN",
		])
			expect(
				(
					await relay.post(
						RELAY_OWNER_CREDENTIALS_PATH,
						{ ref, scope: "s" },
						bearer,
					)
				).json,
			).toEqual({ error: "not_resolvable" });
	});

	it("signs every earlier session and credential out everywhere, and a new sign-in works", async () => {
		const relay = stand({ poll: "granted" });
		const bearer = `Bearer ${Session.parse((await signIn(relay)).token.json).session_token}`;
		const credential = Credential.parse(
			(
				await relay.post(
					RELAY_OWNER_CREDENTIALS_PATH,
					{ ref: "owner://HOBO_CI_ACCOUNT_TOKEN", scope: "s" },
					bearer,
				)
			).json,
		);
		relay.advance(1000);
		const signedOut = await relay.post(
			RELAY_OWNER_SIGN_OUT_EVERYWHERE_PATH,
			WRITER,
			bearer,
		);
		expect(signedOut).toMatchObject({
			status: 200,
			json: { sessions_issued_before_ms: 1_800_000_001_001 },
		});
		expect(
			await relay.login.authenticate(`Bearer ${credential.token}`),
		).toBeUndefined();
		expect(
			(
				await relay.post(
					RELAY_OWNER_CREDENTIALS_PATH,
					{ ref: "github-app://Org/Repo", scope: "s" },
					bearer,
				)
			).json,
		).toEqual({ error: "session_required" });
		relay.advance(1000);
		const again = await signIn(relay);
		expect(again.token.status).toBe(200);
	});

	it("refuses a sign-out without a session, with a bad body, a refused writer or no store", async () => {
		const { relay, bearer } = await session();
		expect(
			await relay.post(RELAY_OWNER_SIGN_OUT_EVERYWHERE_PATH, WRITER),
		).toMatchObject({
			status: 401,
			json: { error: "session_required" },
		});
		expect(
			await relay.post(
				RELAY_OWNER_SIGN_OUT_EVERYWHERE_PATH,
				{ writer_client_id: WRITER.writer_client_id },
				bearer,
			),
		).toMatchObject({ status: 400, json: { error: "invalid_request" } });
		expect(
			await relay.post(
				RELAY_OWNER_SIGN_OUT_EVERYWHERE_PATH,
				{ ...WRITER, writer_client_secret: "synthetic-wrong-secret-0000" },
				bearer,
			),
		).toMatchObject({ status: 403, json: { error: "writer_refused" } });
		const down = stand({
			poll: "granted",
			store: "store_unavailable",
		});
		const downSession = Session.parse((await signIn(down)).token.json);
		expect(
			await down.post(
				RELAY_OWNER_SIGN_OUT_EVERYWHERE_PATH,
				WRITER,
				`Bearer ${downSession.session_token}`,
			),
		).toMatchObject({ status: 502, json: { error: "store_unavailable" } });
	});

	it("refuses an account credential whose sign-in family was revoked", async () => {
		const { relay } = await session();
		const grant = {
			accountId: account.accountId,
			signedInAt: 1_800_000_000_000,
		};
		const plain = relay.login.accountCredential(grant, 900);
		const family = "AAAAAAAAAAAAAAAAAAAAAA";
		const scoped = relay.login.accountCredential({ ...grant, family }, 900);
		expect(await relay.login.authenticate(`Bearer ${scoped}`)).toEqual(account);
		relay.revoke(family);
		expect(await relay.login.authenticate(`Bearer ${scoped}`)).toBeUndefined();
		expect(await relay.login.authenticate(`Bearer ${plain}`)).toEqual(account);
	});

	it("rechecks that the session's owner still administers the installation", async () => {
		for (const owner of ["user", "org-admin"] as const) {
			const { relay, bearer } = await session(owner);
			const body = { ref: "github-app://Org/Repo", scope: "s" };
			expect(
				(await relay.post(RELAY_OWNER_CREDENTIALS_PATH, body, bearer)).status,
			).toBe(200);
			relay.demote();
			expect(
				await relay.post(RELAY_OWNER_CREDENTIALS_PATH, body, bearer),
			).toMatchObject({ status: 403, json: { error: "not_owner" } });
			expect(
				(
					await relay.post(
						RELAY_OWNER_CREDENTIALS_PATH,
						{ ref: "owner://HOBO_CI_ACCOUNT_TOKEN", scope: "s" },
						bearer,
					)
				).json,
			).toEqual({ error: "not_owner" });
		}
	});

	it("refuses without a session, with a forged one, and once it expired", async () => {
		const { relay, bearer } = await session();
		const body = { ref: "github-app://Org/Repo", scope: "s" };
		expect((await relay.post(RELAY_OWNER_CREDENTIALS_PATH, body)).json).toEqual(
			{ error: "session_required" },
		);
		expect(
			(
				await relay.post(
					RELAY_OWNER_CREDENTIALS_PATH,
					body,
					`Bearer ${"S".repeat(52)}`,
				)
			).json,
		).toEqual({ error: "session_required" });
		relay.advance(RELAY_OWNER_SESSION_SECONDS * 1000);
		expect(
			(await relay.post(RELAY_OWNER_CREDENTIALS_PATH, body, bearer)).status,
		).toBe(401);
	});
});
