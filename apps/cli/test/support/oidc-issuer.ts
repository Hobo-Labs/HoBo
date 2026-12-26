import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import type { RequestListener } from "node:http";
import type { JsonObject } from "@hobo/core";
import { createSelfHostedHttpsFixture } from "./https-fixture.js";

export const CLIENT_ID = "hobo-console";

export async function openOidcIssuer(people: readonly string[]) {
	const { privateKey, publicKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
	});
	const grants = new Map<string, URLSearchParams>();
	const encode = (value: JsonObject) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const idToken = (sub: string, nonce: string) => {
		const iat = Math.floor(Date.now() / 1000);
		const body = `${encode({ alg: "RS256", kid: "one", typ: "JWT" })}.${encode({ iss: https.origin, aud: CLIENT_ID, sub, nonce, iat, exp: iat + 300 })}`;
		return `${body}.${sign("sha256", Buffer.from(body), privateKey).toString("base64url")}`;
	};
	const answer: RequestListener = async (req, res) => {
		const url = new URL(req.url ?? "/", https.origin);
		const json = (body: JsonObject, status = 200) =>
			res
				.writeHead(status, { "content-type": "application/json" })
				.end(JSON.stringify(body));
		if (url.pathname === "/.well-known/openid-configuration")
			return json({
				issuer: https.origin,
				authorization_endpoint: `${https.origin}/authorize`,
				token_endpoint: `${https.origin}/token`,
				jwks_uri: `${https.origin}/jwks`,
			});
		if (url.pathname === "/jwks")
			return json({
				keys: [
					{
						...publicKey.export({ format: "jwk" }),
						kid: "one",
						alg: "RS256",
						use: "sig",
					},
				],
			});
		if (url.pathname === "/authorize") {
			const links = people.map((person) => {
				const code = randomUUID();
				const query = new URLSearchParams(url.searchParams);
				query.set("person", person);
				grants.set(code, query);
				const back = new URL(query.get("redirect_uri") ?? "");
				back.searchParams.set("code", code);
				back.searchParams.set("state", query.get("state") ?? "");
				return `<p><a href="${back.href.replaceAll("&", "&amp;")}">${person}</a></p>`;
			});
			return res
				.writeHead(200, { "content-type": "text/html" })
				.end(`<!doctype html><title>Example sign-in</title>${links.join("")}`);
		}
		if (url.pathname === "/token") {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(Buffer.from(chunk));
			const form = new URLSearchParams(Buffer.concat(chunks).toString());
			const code = form.get("code") ?? "";
			const grant = grants.get(code);
			grants.delete(code);
			const challenge = createHash("sha256")
				.update(form.get("code_verifier") ?? "")
				.digest("base64url");
			if (
				grant?.get("code_challenge") !== challenge ||
				grant.get("redirect_uri") !== form.get("redirect_uri") ||
				form.get("client_id") !== CLIENT_ID
			)
				return json({ error: "invalid_grant" }, 400);
			return json({
				token_type: "Bearer",
				id_token: idToken(grant.get("person") ?? "", grant.get("nonce") ?? ""),
			});
		}
		return json({ error: "not_found" }, 404);
	};
	const https = await createSelfHostedHttpsFixture((req, res) =>
		answer(req, res),
	);
	return https;
}
