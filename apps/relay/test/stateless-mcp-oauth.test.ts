import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ORIGIN, openStatelessRelay } from "./stateless-harness.js";

const REDIRECT = "http://127.0.0.1:43117/callback";
const Registered = z.object({ client_id: z.string() });
const Tokens = z.object({
	access_token: z.string(),
	token_type: z.literal("Bearer"),
	expires_in: z.number(),
	refresh_token: z.string(),
});

const ping = (authorization?: string) =>
	new Request(`${ORIGIN}/mcp`, {
		method: "POST",
		headers: {
			accept: "application/json, text/event-stream",
			"content-type": "application/json",
			...(authorization === undefined ? undefined : { authorization }),
		},
		body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
	});

const github = async (request: Request) => {
	const url = new URL(request.url);
	if (url.href === "https://github.com/login/oauth/access_token")
		return Response.json({ access_token: "ghu_owner", token_type: "bearer" });
	if (url.href === "https://api.github.com/user")
		return Response.json({ id: 42, login: "owner" });
	if (url.pathname === "/app/installations/10")
		return Response.json({
			account: { id: 42, login: "owner", type: "User" },
		});
	if (url.pathname.startsWith("/applications/"))
		return new Response(null, { status: 204 });
	return undefined;
};

describe("the stateless relay's MCP OAuth", () => {
	it("tells an unauthenticated MCP client where its protected resource metadata is", async () => {
		const h = await openStatelessRelay();
		const response = await h.relay.handle(ping());
		expect(response.status).toBe(401);
		expect(response.headers.get("www-authenticate")).toBe(
			`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`,
		);
		const metadata = await h.relay.handle(
			new Request(`${ORIGIN}/.well-known/oauth-protected-resource`),
		);
		expect(await metadata.json()).toEqual({
			resource: `${ORIGIN}/mcp`,
			authorization_servers: [ORIGIN],
			bearer_methods_supported: ["header"],
		});
		const server = await h.relay.handle(
			new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
		);
		expect(server.status).toBe(200);
		await h.relay.close();
	});

	it("signs the owner in through GitHub and serves /mcp to the token it issues", async () => {
		const h = await openStatelessRelay({ githubFor: github });
		const registered = Registered.parse(
			await (
				await h.relay.handle(
					new Request(`${ORIGIN}/oauth/register`, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ redirect_uris: [REDIRECT] }),
					}),
				)
			).json(),
		);
		const verifier = randomBytes(32).toString("base64url");
		const authorize = new URL(`${ORIGIN}/oauth/authorize`);
		authorize.search = new URLSearchParams({
			response_type: "code",
			client_id: registered.client_id,
			redirect_uri: REDIRECT,
			code_challenge: createHash("sha256").update(verifier).digest("base64url"),
			code_challenge_method: "S256",
			resource: `${ORIGIN}/mcp`,
			state: "client-state",
		}).toString();
		const page = await (await h.relay.handle(new Request(authorize))).text();
		const consent = /name="consent" value="([A-Za-z0-9_-]+)"/u.exec(page)?.[1];
		const toGithub = await h.relay.handle(
			new Request(`${ORIGIN}/oauth/authorize`, {
				method: "POST",
				headers: {
					origin: ORIGIN,
					"content-type": "application/x-www-form-urlencoded",
				},
				body: new URLSearchParams({
					consent: consent ?? "",
					decision: "allow",
				}).toString(),
			}),
		);
		expect(toGithub.status).toBe(303);
		const state =
			new URL(toGithub.headers.get("location") ?? "").searchParams.get(
				"state",
			) ?? "";
		const cookie = (toGithub.headers.get("set-cookie") ?? "").split(";")[0];
		const callback = new URL(`${ORIGIN}/oauth/callback`);
		callback.search = new URLSearchParams({
			code: "github-code",
			state,
		}).toString();
		const back = await h.relay.handle(
			new Request(callback, { headers: { cookie: cookie ?? "" } }),
		);
		const code =
			new URL(back.headers.get("location") ?? "").searchParams.get("code") ??
			"";
		const exchanged = await h.relay.handle(
			new Request(`${ORIGIN}/oauth/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "authorization_code",
					code,
					redirect_uri: REDIRECT,
					client_id: registered.client_id,
					code_verifier: verifier,
				}).toString(),
			}),
		);
		expect(exchanged.status).toBe(200);
		const tokens = Tokens.parse(await exchanged.json());
		const accepted = await h.relay.handle(
			ping(`Bearer ${tokens.access_token}`),
		);
		expect(accepted.status).toBe(200);
		const refreshed = await h.relay.handle(
			new Request(`${ORIGIN}/oauth/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "refresh_token",
					refresh_token: tokens.refresh_token,
					client_id: registered.client_id,
				}).toString(),
			}),
		);
		expect(refreshed.status).toBe(200);
		const rotated = Tokens.parse(await refreshed.json());
		const replayed = await h.relay.handle(
			new Request(`${ORIGIN}/oauth/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "refresh_token",
					refresh_token: tokens.refresh_token,
					client_id: registered.client_id,
				}).toString(),
			}),
		);
		expect(replayed.status).toBe(400);
		expect(
			(await h.relay.handle(ping(`Bearer ${rotated.access_token}`))).status,
		).toBe(401);
		await h.relay.close();
	});
});
