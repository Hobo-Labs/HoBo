import { parseInfisicalBinding } from "@hobo/secrets-infisical";
import { describe, expect, it } from "vitest";
import {
	OwnerStoreRequired,
	ownerStoreCredentials,
} from "../src/owner-credentials.js";

const binding = parseInfisicalBinding({
	siteUrl: "https://infisical.example",
	projectId: "00000000-0000-0000-0000-000000000000",
	environment: "prod",
	secretPath: "/ci",
});
const identityId = "00000000-0000-0000-0000-000000000000";
const part = (json: string) => Buffer.from(json).toString("base64url");
const workloadJwt = `${part(`{"alg":"RS256","typ":"JWT"}`)}.${part(`{"sub":"repo:example/repo"}`)}.c2lnbmF0dXJl`;

function ownerStore(values: Readonly<Record<string, string>>) {
	const seen: string[] = [];
	const fetch = async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : input);
		seen.push(url.pathname);
		if (url.pathname === "/api/v1/auth/oidc-auth/login")
			return Response.json({
				accessToken: "store-session",
				expiresIn: 600,
				accessTokenMaxTTL: 600,
				tokenType: "Bearer",
			});
		const name = decodeURIComponent(
			url.pathname.slice("/api/v4/secrets/".length),
		);
		const value = values[name];
		if (value === undefined)
			return Response.json({ message: "not found" }, { status: 404 });
		return Response.json({
			secret: { secretKey: name, secretValue: value, version: 1 },
		});
	};
	return {
		seen,
		ownerStore: { binding, identityId, jwt: async () => workloadJwt, fetch },
	};
}

describe("owner store credentials", () => {
	it("signs in with the workload identity only when an entry is read", async () => {
		const store = ownerStore({ AI_GATEWAY_API_KEY: "gateway-key" });
		const credential = ownerStoreCredentials(store);
		expect(store.seen).toEqual([]);
		expect(await credential("owner://AI_GATEWAY_API_KEY")).toBe("gateway-key");
		expect(store.seen).toEqual([
			"/api/v1/auth/oidc-auth/login",
			"/api/v4/secrets/AI_GATEWAY_API_KEY",
		]);
	});

	it("answers nothing for an entry the store does not hold", async () => {
		const credential = ownerStoreCredentials(ownerStore({}));
		expect(await credential("owner://AI_GATEWAY_API_KEY")).toBeUndefined();
	});

	it("refuses to start without an owner store session", async () => {
		await expect(
			ownerStoreCredentials()("owner://AI_GATEWAY_API_KEY"),
		).rejects.toBeInstanceOf(OwnerStoreRequired);
	});
});
