import { fromJson } from "@bufbuild/protobuf";
import { PROVIDER_SETTINGS_PATH } from "@hobo/ci-gh-actions";
import {
	RELAY_OWNER_ACCOUNT_CREDENTIAL,
	RELAY_OWNER_CREDENTIALS_PATH,
	RELAY_OWNER_DEVICE_PATH,
	RELAY_OWNER_TOKEN_PATH,
	RelayOwnerSessionSchema,
} from "@hobo/ci-gh-actions/owner-login";
import { stripReservedHeaders } from "@hobo/core/reserved-headers";
import { z } from "zod";

const cookie = "__Host-hobo_provider_session";
const headers = { "cache-control": "no-store" };
export function providerLogin(
	origin: string,
	login: { handle(request: Request): Promise<Response | undefined> },
) {
	return async (request: Request): Promise<Request | Response> => {
		const path = new URL(request.url).pathname;
		if (
			request.headers.has("authorization") ||
			![
				PROVIDER_SETTINGS_PATH,
				"/ci/providers/login",
				"/ci/providers/token",
				"/ci/providers/logout",
			].includes(path)
		)
			return request;
		const same =
			request.headers.get("origin") === origin ||
			(request.method === "GET" &&
				!request.headers.has("origin") &&
				request.headers.get("sec-fetch-site") === "same-origin");
		if (!same || request.headers.get("x-hobo-owner-control") !== "1")
			return new Response(null, { status: 403, headers });
		if (path === PROVIDER_SETTINGS_PATH) {
			const session = request.headers
				.get("cookie")
				?.split(";")
				.map((part) => part.trim())
				.find((part) => part.startsWith(`${cookie}=`))
				?.slice(cookie.length + 1);
			if (!session) return request;
			const credential = await login.handle(
				new Request(origin + RELAY_OWNER_CREDENTIALS_PATH, {
					method: "POST",
					headers: {
						authorization: `Bearer ${session}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ ref: RELAY_OWNER_ACCOUNT_CREDENTIAL }),
				}),
			);
			if (!credential?.ok) return new Response(null, { status: 401, headers });
			const { token } = z
				.object({ token: z.string().min(1) })
				.parse(await credential.json());
			const next = stripReservedHeaders(request.headers);
			next.set("authorization", `Bearer ${token}`);
			return new Request(request, { headers: next });
		}
		if (request.method !== "POST")
			return new Response(null, { status: 405, headers });
		const respond = (value: string, seconds: number) =>
			new Response(null, {
				status: 204,
				headers: {
					...headers,
					"set-cookie":
						cookie +
						"=" +
						value +
						"; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=" +
						seconds,
				},
			});
		if (path.endsWith("/logout")) return respond("", 0);
		if (path.endsWith("/login"))
			return (
				(await login.handle(
					new Request(origin + RELAY_OWNER_DEVICE_PATH, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: "{}",
					}),
				)) ?? new Response(null, { status: 503, headers })
			);
		const init = {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: request.body,
			duplex: "half",
		} satisfies RequestInit & { duplex: "half" };
		const result = await login.handle(
			new Request(origin + RELAY_OWNER_TOKEN_PATH, init),
		);
		if (!result) return new Response(null, { status: 503, headers });
		if (!result.ok) return result;
		const { sessionToken, expiresIn } = fromJson(
			RelayOwnerSessionSchema,
			await result.json(),
		);
		if (!sessionToken || !expiresIn)
			return new Response(null, { status: 502, headers });
		return respond(sessionToken, expiresIn);
	};
}
