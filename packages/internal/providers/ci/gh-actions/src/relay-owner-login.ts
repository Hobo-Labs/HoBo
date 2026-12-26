import { create, fromJson, type JsonValue, toJson } from "@bufbuild/protobuf";
import type { ControlCredential } from "@hobo/ci-core";
import { compareInstants, type Instant, instant } from "@hobo/core/order";
import {
	accessEnded,
	providerIssuedId,
	type RevocationOutcome,
	revocationFromStatus,
	revocationUnknown,
} from "@hobo/core/revocation";
import { parseGithubAppInstallationRef } from "@hobo/secrets-locators/github-app";
import { z } from "zod";
import {
	createGithubInstallationAdminRecheck,
	createGithubInstallationAdminVerifier,
	fetchGithubUserIdentity,
	type GithubUserIdentity,
} from "./app-registration-http.js";
import type { ControlAuthenticator, ControlPrincipal } from "./control-auth.js";
import type { OnboardingGithubPort } from "./onboarding.js";
import {
	RELAY_OWNER_ACCOUNT_CREDENTIAL,
	RELAY_OWNER_ACCOUNT_CREDENTIAL_SECONDS,
	RELAY_OWNER_CREDENTIALS_PATH,
	RELAY_OWNER_DEVICE_PATH,
	RELAY_OWNER_INSTALLATION_TOKEN_SECONDS,
	RELAY_OWNER_SESSION_SECONDS,
	RELAY_OWNER_SIGN_OUT_EVERYWHERE_PATH,
	RELAY_OWNER_TOKEN_PATH,
	RelayOwnerCredentialRequestSchema,
	RelayOwnerCredentialSchema,
	RelayOwnerDeviceAuthorizationSchema,
	RelayOwnerLoginErrorSchema,
	type RelayOwnerRefusal,
	RelayOwnerSessionSchema,
	RelayOwnerSignOutRequestSchema,
	RelayOwnerSignOutSchema,
	RelayOwnerTokenRequestSchema,
} from "./relay-owner-login-protocol.js";
import { createRelaySealer } from "./relay-sealing.js";

export type RelayOwnerAccount = ControlPrincipal &
	Readonly<Partial<Pick<ControlCredential, "sessionsIssuedBeforeMs">>>;

export type RelaySessionGrantKind = "code" | "refresh";

export type RelaySessionFamilies = Readonly<{
	spend(
		grant: RelaySessionGrantKind,
		id: string,
		expiresAt: number,
	): Promise<"first" | "replayed">;
	revoke(family: string): Promise<void>;
	revoked(family: string): Promise<boolean>;
}>;

export type RelayOwnerGrant = Readonly<{
	accountId: string;
	signedInAt: number;
	family?: string;
}>;

export type RelayOwnerWriter = Readonly<{
	clientId: string;
	clientSecret: string;
}>;

export type RelayOwnerSignOutRefusal =
	| "writer_refused"
	| "ownership_unproven"
	| "store_unavailable";

const SIGN_OUT_REFUSAL_STATUS = {
	writer_refused: 403,
	ownership_unproven: 409,
	store_unavailable: 502,
} as const satisfies Record<RelayOwnerSignOutRefusal, number>;

export class RelayOwnerSignOutError extends Error {
	constructor(readonly refusal: RelayOwnerSignOutRefusal) {
		super(`sign-out refused: ${refusal}`);
		this.name = "RelayOwnerSignOutError";
	}
}

export type RelayOwnerSignOutEverywhere = (
	account: RelayOwnerAccount,
	writer: RelayOwnerWriter,
) => Promise<number>;

export type RelayOwnerIdentity = Readonly<{
	accountId: string;
	github: GithubUserIdentity;
}>;

export type RelayOwnerSignIn =
	| RelayOwnerIdentity
	| "not_configured"
	| "not_owner"
	| "token_not_revoked";

export type RelayOwnerLogin = Readonly<{
	handle(request: Request): Promise<Response | undefined>;
	authenticate: ControlAuthenticator;
	signIn(userToken: string): Promise<RelayOwnerSignIn>;
	recheck(identity: RelayOwnerIdentity): Promise<RelayOwnerAccount | undefined>;
	admits(grant: RelayOwnerGrant): Promise<RelayOwnerAccount | undefined>;
	accountCredential(grant: RelayOwnerGrant, seconds: number): string;
	families: RelaySessionFamilies;
}>;

function processSessionFamilies(now: () => number): RelaySessionFamilies {
	const spent = new Map<string, Instant>();
	const revokedFamilies = new Set<string>();
	return {
		async spend(grant, id, expiresAt) {
			const at = instant(now());
			for (const [key, expiry] of spent)
				if (compareInstants(expiry, at) <= 0) spent.delete(key);
			const key = `${grant}:${id}`;
			if (spent.has(key)) return "replayed";
			spent.set(key, instant(expiresAt));
			return "first";
		},
		async revoke(family) {
			revokedFamilies.add(family);
		},
		async revoked(family) {
			return revokedFamilies.has(family);
		},
	};
}

const SEALING_INFO = "hobo-ci-owner-login/v1";
const MAX_BODY_BYTES = 4096;
const GITHUB_DEVICE_CODE = "https://github.com/login/device/code";
const GITHUB_ACCESS_TOKEN = "https://github.com/login/oauth/access_token";

type SealedKind = "device" | "session" | "control";

const DevicePayload = z
	.object({ g: z.string().min(1).max(512), e: z.number().int() })
	.strict();
const AccountPayload = z
	.object({
		a: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/u),
		e: z.number().int(),
		s: z.number().int().nonnegative(),
		f: z
			.string()
			.regex(/^[A-Za-z0-9_-]{22}$/u)
			.optional(),
	})
	.strict();

const SessionPayload = AccountPayload.extend({
	u: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
	l: z.string().regex(/^[A-Za-z0-9-]{1,100}$/u),
}).strict();

const GithubDeviceCode = z.object({
	device_code: z.string().min(1).max(512),
	user_code: z.string().regex(/^[A-Z0-9-]{4,32}$/u),
	verification_uri: z.literal("https://github.com/login/device"),
	expires_in: z.number().int().positive().max(1800),
	interval: z.number().int().min(1).max(60).optional(),
});
const GithubDeviceReply = z.object({
	error: z.string().max(100).optional(),
	access_token: z.string().min(1).max(4096).optional(),
	token_type: z.string().max(40).optional(),
	interval: z.number().int().min(1).max(120).optional(),
});
const RepositoryInstallation = z.object({
	id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

function reply(status: number, body: JsonValue): Response {
	return Response.json(body, {
		status,
		headers: {
			"cache-control": "no-store",
			"referrer-policy": "no-referrer",
			"x-content-type-options": "nosniff",
		},
	});
}

function refuse(
	status: number,
	error: RelayOwnerRefusal,
	interval?: number,
): Response {
	return reply(
		status,
		toJson(
			RelayOwnerLoginErrorSchema,
			create(
				RelayOwnerLoginErrorSchema,
				interval === undefined ? { error } : { error, interval },
			),
		),
	);
}

async function boundedJson(request: Request): Promise<JsonValue | undefined> {
	const declared = Number(request.headers.get("content-length") ?? "0");
	if (declared > MAX_BODY_BYTES) return undefined;
	const text = await request.text().catch(() => "");
	if (text.length === 0 || text.length > MAX_BODY_BYTES) return undefined;
	try {
		return z.json().parse(JSON.parse(text));
	} catch {
		return undefined;
	}
}

function bearer(header: string | null | undefined): string | undefined {
	const match = /^Bearer ([A-Za-z0-9_-]{40,1000})$/u.exec(header ?? "");
	return match?.[1];
}

export function createRelayOwnerLogin(options: {
	readonly publicOrigin: string;
	readonly clientId: string;
	readonly clientSecret?: string;
	readonly sealingKey: Uint8Array;
	readonly github: OnboardingGithubPort;
	readonly installationToken: (installationId: number) => Promise<string>;
	readonly account: () => Promise<RelayOwnerAccount | undefined>;
	readonly families?: RelaySessionFamilies;
	readonly signOutEverywhere?: RelayOwnerSignOutEverywhere;
	readonly fetch?: typeof fetch;
	readonly now?: () => number;
}): RelayOwnerLogin {
	const origin = new URL(options.publicOrigin).origin;
	if (!/^[A-Za-z0-9_.-]{1,200}$/u.test(options.clientId))
		throw new Error("invalid GitHub App client id");
	const sealer = createRelaySealer({
		sealingKey: options.sealingKey,
		info: SEALING_INFO,
		maxSealedLength: 1000,
	});
	const send = options.fetch ?? fetch;
	const now = options.now ?? Date.now;
	const families = options.families ?? processSessionFamilies(now);

	function seal(kind: SealedKind, payload: Record<string, string | number>) {
		return sealer.seal(kind, payload);
	}

	function unseal(kind: SealedKind, sealed: string): JsonValue | undefined {
		return sealer.unseal(kind, sealed);
	}

	async function admits(
		grant: RelayOwnerGrant,
	): Promise<RelayOwnerAccount | undefined> {
		const account = await options.account();
		if (
			account?.accountId !== grant.accountId ||
			grant.signedInAt < (account.sessionsIssuedBeforeMs ?? 0)
		)
			return undefined;
		if (grant.family !== undefined && (await families.revoked(grant.family)))
			return undefined;
		return account;
	}

	function grantOf(payload: z.infer<typeof AccountPayload>): RelayOwnerGrant {
		return payload.f === undefined
			? { accountId: payload.a, signedInAt: payload.s }
			: { accountId: payload.a, signedInAt: payload.s, family: payload.f };
	}

	async function controlAccount(
		token: string | undefined,
	): Promise<RelayOwnerAccount | undefined> {
		if (token === undefined) return undefined;
		const payload = AccountPayload.safeParse(unseal("control", token));
		if (!payload.success || payload.data.e <= now()) return undefined;
		return admits(grantOf(payload.data));
	}

	async function ownerSession(
		token: string | undefined,
	): Promise<
		| { account: RelayOwnerAccount; grant: RelayOwnerGrant }
		| "session_required"
		| "not_owner"
	> {
		if (token === undefined) return "session_required";
		const payload = SessionPayload.safeParse(unseal("session", token));
		if (!payload.success || payload.data.e <= now()) return "session_required";
		const { u, l, ...account } = payload.data;
		const grant = grantOf(account);
		if ((await admits(grant)) === undefined) return "session_required";
		const rechecked = await recheck({
			accountId: grant.accountId,
			github: { id: u, login: l },
		});
		return rechecked === undefined
			? "not_owner"
			: { account: rechecked, grant };
	}

	async function github(url: string, body: URLSearchParams) {
		const response = await send(url, {
			method: "POST",
			headers: {
				accept: "application/json",
				"content-type": "application/x-www-form-urlencoded",
			},
			body,
			redirect: "error",
			signal: AbortSignal.timeout(15000),
		});
		return {
			ok: response.ok,
			body: z.json().parse(await response.json()),
		};
	}

	async function dropUserToken(token: string): Promise<RevocationOutcome> {
		if (options.clientSecret === undefined)
			return revocationUnknown(
				"the relay has no GitHub App client secret to revoke the sign-in token with",
			);
		const basic = Buffer.from(
			`${options.clientId}:${options.clientSecret}`,
		).toString("base64");
		try {
			const application = providerIssuedId(options.clientId);
			const response = await send(
				`https://api.github.com/applications/${encodeURIComponent(options.clientId)}/token`,
				{
					method: "DELETE",
					headers: {
						accept: "application/vnd.github+json",
						authorization: `Basic ${basic}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ access_token: token }),
					redirect: "error",
					signal: AbortSignal.timeout(15000),
				},
			);
			await response.body?.cancel();
			return revocationFromStatus(application, response.status, [204]);
		} catch (error) {
			return revocationUnknown(
				`revoking the sign-in token failed: ${error instanceof Error ? error.name : "error"}`,
			);
		}
	}

	async function isOwner(account: RelayOwnerAccount, userToken: string) {
		const verify = createGithubInstallationAdminVerifier({
			github: options.github,
			getUserToken: async () => userToken,
			fetch: send,
		});
		for (const installationId of account.installationIds)
			if (
				await verify(
					{ accountId: account.accountId, subject: "owner-login" },
					installationId,
				)
			)
				return true;
		return false;
	}

	const recheckAdmin = createGithubInstallationAdminRecheck({
		github: options.github,
		installationToken: options.installationToken,
		fetch: send,
	});

	async function identify(userToken: string): Promise<RelayOwnerSignIn> {
		const account = await options.account();
		if (account === undefined) return "not_configured";
		const user = await fetchGithubUserIdentity(userToken, send);
		if (user === undefined || !(await isOwner(account, userToken)))
			return "not_owner";
		return { accountId: account.accountId, github: user };
	}

	async function signIn(userToken: string): Promise<RelayOwnerSignIn> {
		let identified: RelayOwnerSignIn;
		try {
			identified = await identify(userToken);
		} catch (error) {
			await dropUserToken(userToken);
			throw error;
		}
		return accessEnded(await dropUserToken(userToken))
			? identified
			: "token_not_revoked";
	}

	async function recheck(
		identity: RelayOwnerIdentity,
	): Promise<RelayOwnerAccount | undefined> {
		const account = await options.account();
		if (account?.accountId !== identity.accountId) return undefined;
		for (const installationId of account.installationIds)
			if (await recheckAdmin(identity.github, installationId)) return account;
		return undefined;
	}

	function accountCredential(grant: RelayOwnerGrant, seconds: number): string {
		const a = grant.accountId;
		const e = now() + seconds * 1000;
		const s = grant.signedInAt;
		return seal(
			"control",
			grant.family === undefined ? { a, e, s } : { a, e, s, f: grant.family },
		);
	}

	async function device(): Promise<Response> {
		const account = await options.account();
		if (account === undefined || account.installationIds.length === 0)
			return refuse(409, "not_configured");
		const started = await github(
			GITHUB_DEVICE_CODE,
			new URLSearchParams({ client_id: options.clientId }),
		).catch(() => undefined);
		const code = GithubDeviceCode.safeParse(started?.body);
		if (!started?.ok || !code.success) {
			const disabled = GithubDeviceReply.safeParse(started?.body);
			return disabled.success && disabled.data.error === "device_flow_disabled"
				? refuse(503, "device_flow_unavailable")
				: refuse(502, "github_refused");
		}
		return reply(
			200,
			toJson(
				RelayOwnerDeviceAuthorizationSchema,
				create(RelayOwnerDeviceAuthorizationSchema, {
					deviceCode: seal("device", {
						g: code.data.device_code,
						e: now() + code.data.expires_in * 1000,
					}),
					userCode: code.data.user_code,
					verificationUri: code.data.verification_uri,
					expiresIn: code.data.expires_in,
					interval: code.data.interval ?? 5,
				}),
			),
		);
	}

	async function token(request: Request): Promise<Response> {
		const body = await boundedJson(request);
		let deviceCode: string;
		try {
			deviceCode = fromJson(
				RelayOwnerTokenRequestSchema,
				body ?? null,
			).deviceCode;
		} catch {
			return refuse(400, "invalid_request");
		}
		const payload = DevicePayload.safeParse(unseal("device", deviceCode));
		if (!payload.success) return refuse(400, "invalid_request");
		if (payload.data.e <= now()) return refuse(400, "expired_token");
		const account = await options.account();
		if (account === undefined) return refuse(409, "not_configured");
		const polled = await github(
			GITHUB_ACCESS_TOKEN,
			new URLSearchParams({
				client_id: options.clientId,
				device_code: payload.data.g,
				grant_type: "urn:ietf:params:oauth:grant-type:device_code",
			}),
		).catch(() => undefined);
		const result = GithubDeviceReply.safeParse(polled?.body);
		if (polled === undefined || !result.success)
			return refuse(502, "github_refused");
		const userToken = result.data.access_token;
		if (
			polled.ok &&
			userToken !== undefined &&
			result.data.token_type?.toLowerCase() === "bearer"
		) {
			const signedIn = await signIn(userToken);
			if (signedIn === "not_configured") return refuse(409, "not_configured");
			if (signedIn === "not_owner") return refuse(403, "not_owner");
			if (signedIn === "token_not_revoked")
				return refuse(502, "github_refused");
			return reply(
				200,
				toJson(
					RelayOwnerSessionSchema,
					create(RelayOwnerSessionSchema, {
						sessionToken: seal("session", {
							a: signedIn.accountId,
							u: signedIn.github.id,
							l: signedIn.github.login,
							e: now() + RELAY_OWNER_SESSION_SECONDS * 1000,
							s: now(),
						}),
						expiresIn: RELAY_OWNER_SESSION_SECONDS,
					}),
				),
			);
		}
		switch (result.data.error) {
			case "authorization_pending":
				return refuse(400, "authorization_pending");
			case "slow_down":
				return refuse(400, "slow_down", result.data.interval ?? 10);
			case "access_denied":
				return refuse(400, "access_denied");
			case "expired_token":
				return refuse(400, "expired_token");
			case "device_flow_disabled":
				return refuse(503, "device_flow_unavailable");
			default:
				return refuse(502, "github_refused");
		}
	}

	async function installationToken(
		account: RelayOwnerAccount,
		ref: string,
	): Promise<Response> {
		const repository = parseGithubAppInstallationRef(ref);
		if (repository === undefined) return refuse(400, "invalid_request");
		const found = await options.github
			.appRequest(
				`/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}/installation`,
			)
			.catch(() => undefined);
		if (found === undefined || found.status >= 500)
			return refuse(502, "github_refused");
		if (found.status === 404) return refuse(403, "not_bound");
		const installation = found.ok
			? RepositoryInstallation.safeParse(await found.json().catch(() => null))
			: undefined;
		if (installation === undefined || !installation.success)
			return refuse(502, "github_refused");
		if (!account.installationIds.includes(installation.data.id))
			return refuse(403, "not_bound");
		const minted = await options
			.installationToken(installation.data.id)
			.catch(() => undefined);
		if (minted === undefined) return refuse(502, "github_refused");
		return reply(
			200,
			toJson(
				RelayOwnerCredentialSchema,
				create(RelayOwnerCredentialSchema, {
					token: minted,
					expiresIn: RELAY_OWNER_INSTALLATION_TOKEN_SECONDS,
				}),
			),
		);
	}

	async function credentials(request: Request): Promise<Response> {
		const session = await ownerSession(
			bearer(request.headers.get("authorization")),
		);
		if (session === "session_required") return refuse(401, "session_required");
		if (session === "not_owner") return refuse(403, "not_owner");
		const { account, grant } = session;
		const body = await boundedJson(request);
		let ref: string;
		try {
			ref = fromJson(RelayOwnerCredentialRequestSchema, body ?? null).ref;
		} catch {
			return refuse(400, "invalid_request");
		}
		if (ref === RELAY_OWNER_ACCOUNT_CREDENTIAL)
			return reply(
				200,
				toJson(
					RelayOwnerCredentialSchema,
					create(RelayOwnerCredentialSchema, {
						token: accountCredential(
							grant,
							RELAY_OWNER_ACCOUNT_CREDENTIAL_SECONDS,
						),
						expiresIn: RELAY_OWNER_ACCOUNT_CREDENTIAL_SECONDS,
					}),
				),
			);
		if (parseGithubAppInstallationRef(ref) !== undefined)
			return installationToken(account, ref);
		return refuse(404, "not_resolvable");
	}

	async function signOut(request: Request): Promise<Response> {
		const session = await ownerSession(
			bearer(request.headers.get("authorization")),
		);
		if (session === "session_required") return refuse(401, "session_required");
		if (session === "not_owner") return refuse(403, "not_owner");
		if (options.signOutEverywhere === undefined)
			return refuse(409, "not_configured");
		const body = await boundedJson(request);
		let writer: RelayOwnerWriter;
		try {
			const parsed = fromJson(RelayOwnerSignOutRequestSchema, body ?? null);
			writer = {
				clientId: parsed.writerClientId,
				clientSecret: parsed.writerClientSecret,
			};
		} catch {
			return refuse(400, "invalid_request");
		}
		if (writer.clientId === "" || writer.clientSecret === "")
			return refuse(400, "invalid_request");
		try {
			const sessionsIssuedBeforeMs = await options.signOutEverywhere(
				session.account,
				writer,
			);
			return reply(
				200,
				toJson(
					RelayOwnerSignOutSchema,
					create(RelayOwnerSignOutSchema, { sessionsIssuedBeforeMs }),
				),
			);
		} catch (error) {
			if (error instanceof RelayOwnerSignOutError)
				return refuse(SIGN_OUT_REFUSAL_STATUS[error.refusal], error.refusal);
			throw error;
		}
	}

	return Object.freeze({
		async handle(request: Request): Promise<Response | undefined> {
			const url = new URL(request.url);
			const route =
				url.pathname === RELAY_OWNER_DEVICE_PATH
					? device
					: url.pathname === RELAY_OWNER_TOKEN_PATH
						? token
						: url.pathname === RELAY_OWNER_CREDENTIALS_PATH
							? credentials
							: url.pathname === RELAY_OWNER_SIGN_OUT_EVERYWHERE_PATH
								? signOut
								: undefined;
			if (route === undefined) return undefined;
			const browser = request.headers.get("origin");
			if (request.method !== "POST" || (browser !== null && browser !== origin))
				return refuse(request.method === "POST" ? 403 : 405, "invalid_request");
			try {
				return await route(request);
			} catch {
				return refuse(502, "github_refused");
			}
		},
		async authenticate(header) {
			return controlAccount(bearer(header));
		},
		signIn,
		recheck,
		admits,
		accountCredential,
		families,
	});
}
