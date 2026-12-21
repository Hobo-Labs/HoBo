import { randomBytes } from "node:crypto";
import { stripReservedHeaders } from "@hobo/core/reserved-headers";
import type { ControlAuthenticator } from "./control-auth.js";
import { PROVIDER_SETTINGS_PATH } from "./provider-settings.js";

export function providerPairing(
	origin: string,
	authenticate: ControlAuthenticator,
	now = Date.now,
) {
	const secure = origin.startsWith("https:");
	const cookie = secure ? "__Host-hobo_providers" : "hobo_providers";
	const sessions = new Map<
		string,
		{ expires: number; authorization?: string }
	>();
	const codes = new Map<string, string>();
	const headers = { "cache-control": "no-store" };
	const refused = (status: number) => new Response(null, { status, headers });
	return async (request: Request): Promise<Response | Request> => {
		const path = new URL(request.url).pathname;
		if (
			![
				PROVIDER_SETTINGS_PATH,
				"/ci/providers/login",
				"/ci/providers/logout",
				"/ci/providers/pair",
			].includes(path)
		)
			return request;
		for (const [key, session] of sessions)
			if (session.expires <= now()) sessions.delete(key);
		for (const [code, key] of codes) if (!sessions.has(key)) codes.delete(code);
		const authorization = request.headers.get("authorization");
		if (path === "/ci/providers/pair") {
			if (request.method !== "POST" || !authorization) return refused(401);
			const principal = await authenticate(authorization);
			if (!principal?.scopes.includes("policy:read")) return refused(403);
			const code = request.headers.get("x-hobo-pair") ?? "";
			const key = codes.get(code);
			if (!key) return refused(410);
			codes.delete(code);
			const pending = sessions.get(key);
			const approvedAt = now();
			if (!pending || pending.expires <= approvedAt) return refused(410);
			sessions.set(key, { authorization, expires: approvedAt + 900000 });
			return refused(204);
		}
		if (path === PROVIDER_SETTINGS_PATH && authorization) return request;
		const same =
			request.headers.get("origin") === origin ||
			(request.method === "GET" &&
				!request.headers.has("origin") &&
				request.headers.get("sec-fetch-site") === "same-origin");
		if (!same || request.headers.get("x-hobo-owner-control") !== "1")
			return refused(403);
		const id =
			request.headers
				.get("cookie")
				?.split(";")
				.map((part) => part.trim())
				.find((part) => part.startsWith(`${cookie}=`))
				?.slice(cookie.length + 1) ?? "";
		if (path === PROVIDER_SETTINGS_PATH) {
			const active = sessions.get(id);
			if (!active?.authorization) return refused(401);
			const next = stripReservedHeaders(request.headers);
			next.set("authorization", active.authorization);
			return new Request(request, { headers: next });
		}
		if (request.method !== "POST") return refused(405);
		sessions.delete(id);
		const set = (key: string) => ({
			...headers,
			"set-cookie":
				cookie +
				"=" +
				key +
				"; Path=/; HttpOnly; SameSite=Strict; Max-Age=" +
				(key ? 1020 : 0) +
				(secure ? "; Secure" : ""),
		});
		if (path.endsWith("/logout"))
			return new Response(null, { status: 204, headers: set("") });
		if (sessions.size >= 256) return refused(429);
		const key = randomBytes(32).toString("hex");
		const code = randomBytes(8).toString("hex");
		sessions.set(key, { expires: now() + 120000 });
		codes.set(code, key);
		return Response.json({ code }, { headers: set(key) });
	};
}
