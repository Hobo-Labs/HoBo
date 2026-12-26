import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ConsoleIdentityProvider,
	type ConsolePage,
	createControlApiServer,
} from "../../src/index.js";

async function freePort() {
	const probe = createServer().listen(0, "127.0.0.1");
	await once(probe, "listening");
	const address = probe.address();
	await new Promise((closed) => probe.close(closed));
	if (address === null || !(address instanceof Object))
		throw new Error("no port");
	return address.port;
}

export async function openConsoleWorld(
	pages: readonly ConsolePage[],
	tenants: Record<string, string[]>,
) {
	const hoboHome = await mkdtemp(join(tmpdir(), "hobo-console-"));
	const port = await freePort();
	const origin = `http://localhost:${port}`;
	const state = { now: 1_800_000_000_000, person: "ada", tenants };
	const reported: Error[] = [];
	const challenges = new Map<string, string>();
	const provider: ConsoleIdentityProvider = {
		id: "example",
		async begin({ state: given, redirectUri, codeChallenge }) {
			challenges.set(given, codeChallenge);
			const url = new URL(redirectUri);
			url.searchParams.set("state", given);
			url.searchParams.set("code", state.person);
			return { url: url.href };
		},
		async complete({ code, state: given, codeVerifier }) {
			const digest = await crypto.subtle.digest(
				"SHA-256",
				new TextEncoder().encode(codeVerifier),
			);
			return challenges.get(given) === Buffer.from(digest).toString("base64url")
				? {
						ok: true,
						value: {
							principal: { kind: "user", id: `idp.example/${code}` },
							claims: { sub: code },
						},
					}
				: { ok: false };
		},
	};
	const server = await createControlApiServer({
		hoboHome,
		port,
		console: {
			origin,
			pages,
			now: () => state.now,
			report: (error) => reported.push(error),
			signIn: {
				providers: [provider],
				directory: {
					tenantsOf: async (_principal, { sub }) =>
						(state.tenants[sub ?? ""] ?? []).map((tenant) => ({ tenant })),
				},
			},
		},
	});

	const visit = (path: string, init: RequestInit = {}) =>
		fetch(new URL(path, origin), { redirect: "manual", ...init });
	const cookieFrom = (response: Response, name: string) =>
		response.headers
			.getSetCookie()
			.find((cookie) => cookie.startsWith(`${name}=`))
			?.split(";")[0] ?? "";

	async function signIn(person: string, held = "") {
		state.person = person;
		const begun = await visit("/console/sign-in/example");
		const answer = await visit(begun.headers.get("location") ?? "", {
			headers: {
				cookie: [cookieFrom(begun, "__Host-hobo-console-sign-in"), held]
					.filter(Boolean)
					.join("; "),
			},
		});
		const cookie = cookieFrom(answer, "__Host-hobo-console");
		const get = (path: string) => visit(path, { headers: { cookie } });
		return {
			answer,
			cookie,
			get,
			async csrf(path: string) {
				const page = await (await get(path)).text();
				return /name="_csrf" value="([^"]+)"/u.exec(page)?.[1] ?? "";
			},
			post: (
				path: string,
				fields: Record<string, string>,
				headers: Record<string, string> = {},
			) =>
				visit(path, {
					method: "POST",
					headers: { cookie, origin, ...headers },
					body: new URLSearchParams(fields),
				}),
		};
	}

	return {
		origin,
		state,
		reported,
		visit,
		signIn,
		cookieFrom,
		async close() {
			await server.close();
			await rm(hoboHome, { recursive: true, force: true });
		},
	};
}
