import { randomBytes } from "node:crypto";
import type { JsonObject } from "@bufbuild/protobuf";
import { z } from "zod";

export type InfisicalClaimStore = Readonly<{
	fetch: typeof fetch;
	values: ReadonlyMap<string, string>;
}>;

const OidcLogin = z.object({ identityId: z.string(), jwt: z.string() });
const SecretWrite = z.object({ secretValue: z.string() });

function reply(status: number, body: JsonObject): Response {
	return Response.json(body, { status });
}

function refused(status: 400 | 401 | 404): Response {
	return reply(status, {
		statusCode: status,
		error: { 400: "BadRequest", 401: "UnauthorizedError", 404: "NotFound" }[
			status
		],
	});
}

function readSecret(key: string, value: string): JsonObject {
	return {
		secretKey: key,
		secretValue: value,
		version: 1,
		type: "shared",
		secretValueHidden: false,
	};
}

export function infisicalClaimStore(
	identity: Readonly<{ identityId: string; jwt: string }>,
): InfisicalClaimStore {
	const values = new Map<string, string>();
	const tokens = new Set<string>();

	const serve: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		const body = String(init?.body ?? "null");
		if (method === "POST" && url.pathname === "/api/v1/auth/oidc-auth/login") {
			const login = OidcLogin.safeParse(JSON.parse(body));
			if (
				!login.success ||
				login.data.identityId !== identity.identityId ||
				login.data.jwt !== identity.jwt
			)
				return refused(401);
			const token = `claim-store-${randomBytes(8).toString("hex")}`;
			tokens.add(token);
			return reply(200, {
				accessToken: token,
				expiresIn: 7200,
				tokenType: "Bearer",
			});
		}
		const authorization = new Headers(init?.headers).get("authorization");
		if (!tokens.has(authorization?.replace(/^Bearer /u, "") ?? ""))
			return refused(401);
		if (method === "GET" && url.pathname === "/api/v4/secrets")
			return reply(200, {
				secrets: [...values].map(([key, value]) => readSecret(key, value)),
			});
		const name = /^\/api\/v4\/secrets\/([^/]+)$/u.exec(url.pathname)?.[1];
		if (name === undefined) return refused(404);
		const key = decodeURIComponent(name);
		if (method === "GET") {
			const value = values.get(key);
			return value === undefined
				? refused(404)
				: reply(200, { secret: readSecret(key, value) });
		}
		const write = SecretWrite.safeParse(JSON.parse(body));
		if (method !== "POST" || !write.success || values.has(key))
			return refused(400);
		values.set(key, write.data.secretValue);
		return reply(200, {
			secret: { secretKey: key, version: 1, type: "shared" },
		});
	};
	return { fetch: serve, values };
}
