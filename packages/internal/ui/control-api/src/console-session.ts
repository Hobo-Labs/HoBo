import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { PrincipalRef } from "@hobo/core";
import { constantTimeEqual } from "@hobo/core/constant-time";

export type ConsoleSession = Readonly<{ tenant: string; principal: string }>;

type Claims = Readonly<Record<string, string>>;

export type ConsoleIdentityProvider = Readonly<{
	id: string;
	begin(
		input: Readonly<{
			state: string;
			redirectUri: string;
			codeChallenge: string;
		}>,
	): Promise<Readonly<{ url: string }>>;
	complete(
		input: Readonly<{
			code: string;
			state: string;
			redirectUri: string;
			codeVerifier: string;
		}>,
	): Promise<
		| Readonly<{
				ok: true;
				value: Readonly<{ principal: PrincipalRef; claims: Claims }>;
		  }>
		| Readonly<{ ok: false }>
	>;
}>;

export type ConsoleSignIn = Readonly<{
	providers: readonly ConsoleIdentityProvider[];
	directory: Readonly<{
		tenantsOf(
			principal: PrincipalRef,
			claims: Claims,
		): Promise<readonly Readonly<{ tenant: string }>[]>;
	}>;
}>;

type Held = {
	readonly principal: PrincipalRef;
	readonly claims: Claims;
	readonly endsAt: number;
	readonly csrf: string;
	idleAt: number;
	tenant: string;
};

export type LiveSession = Readonly<{
	held: object;
	session: ConsoleSession;
	tenants: readonly string[];
	csrf: string;
	choose(tenant: string): boolean;
	end(): void;
}>;

export const SESSION_COOKIE = "__Host-hobo-console";
export const SIGN_IN_COOKIE = "__Host-hobo-console-sign-in";
const ATTRIBUTES = "Path=/; Secure; HttpOnly; SameSite=Lax";
const SIGN_IN_SECONDS = 600;
const SESSION_MS = 12 * 3_600_000;
const IDLE_MS = 30 * 60_000;
const MAX_SESSIONS = 10_000;
const MAX_SESSIONS_PER_PERSON = 10;

const secret = () => randomBytes(32).toString("base64url");
const derive = (purpose: string, value: string) =>
	createHash("sha256")
		.update(`hobo-console/${purpose}/v1\u0000`)
		.update(value)
		.digest("base64url");

export function cookieOf(
	request: IncomingMessage,
	name: string,
): string | undefined {
	const values = (request.headers.cookie ?? "")
		.split(";")
		.map((part) => part.trim())
		.filter((part) => part.startsWith(`${name}=`));
	return values.length === 1 ? values[0]?.slice(name.length + 1) : undefined;
}

const issued = (name: string, value: string, seconds?: number) =>
	`${name}=${value}; ${ATTRIBUTES}${seconds === undefined ? "" : `; Max-Age=${seconds}`}`;

export const cleared = (name: string) => issued(name, "", 0);

export function createConsoleSessions(
	{ providers, directory }: ConsoleSignIn,
	redirectUri: string,
	now: () => number,
) {
	const sessions = new Map<string, Held>();

	const tenantsOf = async (principal: PrincipalRef, claims: Claims) =>
		[
			...new Set(
				(await directory.tenantsOf(principal, claims)).map(
					({ tenant }) => tenant,
				),
			),
		].sort();

	function admit(key: string, held: Held) {
		const at = now();
		const own: string[] = [];
		for (const [id, entry] of sessions) {
			if (entry.endsAt <= at || entry.idleAt <= at) sessions.delete(id);
			else if (entry.principal.id === held.principal.id) own.push(id);
		}
		if (own.length >= MAX_SESSIONS_PER_PERSON) sessions.delete(own[0] ?? "");
		if (sessions.size >= MAX_SESSIONS) return false;
		sessions.set(key, held);
		return true;
	}

	return {
		async begin(id: string) {
			const provider = providers.find((entry) => entry.id === id);
			if (provider === undefined) return undefined;
			const seed = secret();
			const { url } = await provider.begin({
				state: derive("state", seed),
				redirectUri,
				codeChallenge: createHash("sha256")
					.update(derive("verifier", seed))
					.digest("base64url"),
			});
			return {
				url,
				cookie: issued(SIGN_IN_COOKIE, `${id}.${seed}`, SIGN_IN_SECONDS),
			};
		},

		async complete(
			request: IncomingMessage,
			answer: URLSearchParams,
		): Promise<
			| Readonly<{ ok: true; cookie: string }>
			| Readonly<{ ok: false; reason: "refused" | "no-tenant" | "full" }>
		> {
			const [id, seed, ...rest] = (
				cookieOf(request, SIGN_IN_COOKIE) ?? ""
			).split(".");
			const provider = providers.find((entry) => entry.id === id);
			const state = answer.get("state") ?? "";
			const code = answer.get("code");
			if (
				provider === undefined ||
				!seed ||
				rest.length > 0 ||
				!code ||
				!constantTimeEqual(state, derive("state", seed))
			)
				return { ok: false, reason: "refused" };
			const signedIn = await provider.complete({
				code,
				state: derive("state", seed),
				redirectUri,
				codeVerifier: derive("verifier", seed),
			});
			if (!signedIn.ok || signedIn.value.principal.kind !== "user")
				return { ok: false, reason: "refused" };
			const { principal, claims } = signedIn.value;
			const [tenant] = await tenantsOf(principal, claims);
			if (tenant === undefined) return { ok: false, reason: "no-tenant" };
			const token = secret();
			const at = now();
			const admitted = admit(derive("session", token), {
				principal,
				claims,
				tenant,
				csrf: secret(),
				endsAt: at + SESSION_MS,
				idleAt: at + IDLE_MS,
			});
			if (admitted)
				sessions.delete(
					derive("session", cookieOf(request, SESSION_COOKIE) ?? ""),
				);
			return admitted
				? { ok: true, cookie: issued(SESSION_COOKIE, token) }
				: { ok: false, reason: "full" };
		},

		async resolve(request: IncomingMessage): Promise<LiveSession | undefined> {
			const token = cookieOf(request, SESSION_COOKIE);
			if (!token) return undefined;
			const key = derive("session", token);
			const held = sessions.get(key);
			if (held === undefined) return undefined;
			const at = now();
			const tenants =
				held.endsAt <= at || held.idleAt <= at
					? []
					: await tenantsOf(held.principal, held.claims);
			if (!sessions.has(key)) return undefined;
			if (!tenants.includes(held.tenant)) {
				sessions.delete(key);
				return undefined;
			}
			held.idleAt = at + IDLE_MS;
			return {
				held,
				session: Object.freeze({
					tenant: held.tenant,
					principal: held.principal.id,
				}),
				tenants,
				csrf: derive("csrf", `${held.csrf}\u0000${held.tenant}`),
				choose(tenant) {
					if (!tenants.includes(tenant)) return false;
					held.tenant = tenant;
					return true;
				},
				end() {
					sessions.delete(key);
				},
			};
		},
	};
}
