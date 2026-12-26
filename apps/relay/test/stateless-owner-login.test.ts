import { PROVIDER_SETTINGS_PATH } from "@hobo/ci-gh-actions";
import { createMemoryBlobSdk } from "@hobo/data-vercel-blob";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { providerSettingsBlob } from "../src/provider-settings.js";
import { relayOwnerAccount } from "../src/stateless-composition.js";
import { ORIGIN, openStatelessRelay } from "./stateless-harness.js";

const Sealed = z.object({ device_code: z.string() });
const Session = z.object({ session_token: z.string() });
const Credential = z.object({ token: z.string(), expires_in: z.number() });

async function post(
	relay: Awaited<ReturnType<typeof openStatelessRelay>>["relay"],
	path: string,
	body: Readonly<Record<string, string>>,
	authorization?: string,
) {
	return relay.handle(
		new Request(`${ORIGIN}${path}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(authorization !== undefined ? { authorization } : undefined),
			},
			body: JSON.stringify(body),
		}),
	);
}

describe("the stateless relay's owner sign-in", () => {
	it("renews account access on a new relay instance until the owner session expires", async () => {
		let signIns = 0;
		const h = await openStatelessRelay({
			providerSettings: providerSettingsBlob(
				"store_test",
				ORIGIN,
				createMemoryBlobSdk(),
			),
			githubFor: async (request) => {
				const url = new URL(request.url);
				if (url.href === "https://github.com/login/device/code") {
					signIns++;
					return Response.json({
						device_code: "github-device-code",
						user_code: "ABCD-EFGH",
						verification_uri: "https://github.com/login/device",
						expires_in: 900,
						interval: 5,
					});
				}
				if (url.href === "https://github.com/login/oauth/access_token")
					return Response.json({
						access_token: "ghu_owner",
						token_type: "bearer",
					});
				if (url.href === "https://api.github.com/user")
					return Response.json({ id: 42, login: "owner" });
				if (url.pathname === "/app/installations/10")
					return Response.json({
						account: { id: 42, login: "owner", type: "User" },
					});
				if (url.pathname.startsWith("/applications/"))
					return new Response(null, { status: 204 });
				return undefined;
			},
		});
		const browser = (path: string, body: { device_code?: string }) =>
			h.relay.handle(
				new Request(ORIGIN + path, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-hobo-owner-control": "1",
						origin: ORIGIN,
					},
					body: JSON.stringify(body),
				}),
			);
		const flow = await (await browser("/ci/providers/login", {})).json();
		expect(flow.user_code).toBe("ABCD-EFGH");
		const signed = await browser("/ci/providers/token", {
			device_code: flow.device_code,
		});
		expect(signed.status).toBe(204);
		const cookie = signed.headers.get("set-cookie")?.split(";")[0] ?? "";
		const settings = await h.relay.handle(
			new Request(ORIGIN + PROVIDER_SETTINGS_PATH, {
				headers: {
					cookie,
					"sec-fetch-site": "same-origin",
					"x-hobo-owner-control": "1",
				},
			}),
		);
		expect(settings.status).toBe(200);
		expect(await settings.json()).toMatchObject({
			integrations: [],
			canWrite: true,
		});
		expect(signIns).toBe(1);
		const device = Sealed.parse(
			await (await post(h.relay, "/owner-login/device", {})).json(),
		);
		const session = Session.parse(
			await (
				await post(h.relay, "/owner-login/token", {
					device_code: device.device_code,
				})
			).json(),
		);
		expect(signIns).toBe(2);
		const beforeRenewal = signIns;
		let active = h.relay;
		const exchange = () =>
			post(
				active,
				"/owner-login/credentials",
				{ ref: "owner://HOBO_CI_ACCOUNT_TOKEN", scope: "hobo ci status" },
				`Bearer ${session.session_token}`,
			);
		const credential = Credential.parse(await (await exchange()).json());
		expect(credential.expires_in).toBe(900);
		const policy = (authorization: string) =>
			active.handle(
				new Request(`${ORIGIN}/ci/accounts/self/policy`, {
					headers: { authorization },
				}),
			);
		expect((await policy(`Bearer ${credential.token}`)).status).toBe(200);
		expect((await policy(`Bearer ${session.session_token}`)).status).toBe(401);
		await h.relay.close();
		active = await h.openReplica();
		expect((await policy(`Bearer ${credential.token}`)).status).toBe(200);
		h.clock.advance(900_000);
		expect((await policy(`Bearer ${credential.token}`)).status).toBe(401);
		const renewed = Credential.parse(await (await exchange()).json());
		expect(renewed.token).not.toBe(credential.token);
		expect((await policy(`Bearer ${renewed.token}`)).status).toBe(200);
		h.clock.advance(8 * 60 * 60 * 1000 - 900_000);
		expect((await exchange()).status).toBe(401);
		expect(signIns).toBe(beforeRenewal);
		const unknown = await post(active, "/owner-login/other", {});
		expect(unknown.status).toBe(404);
		await active.close();
	});

	it("binds the bootstrap account's installations and scopes, and nothing for another account", () => {
		const tokens = JSON.stringify({
			tokens: [
				{
					accountId: "hobo-labs",
					installationIds: [10],
					tokenSha256: "a".repeat(64),
					scopes: ["policy:read"],
					sessionsIssuedBeforeMs: 3,
				},
				{
					accountId: "hobo-labs",
					installationIds: [10, 12],
					tokenSha256: "b".repeat(64),
					scopes: ["repositories:write"],
				},
				{
					accountId: "someone-else",
					installationIds: [20],
					tokenSha256: "c".repeat(64),
					scopes: ["policy:write"],
				},
			],
		});
		expect(relayOwnerAccount(tokens, "hobo-labs")).toEqual({
			accountId: "hobo-labs",
			installationIds: [10, 12],
			scopes: ["policy:read", "repositories:write"],
			sessionsIssuedBeforeMs: 3,
		});
		expect(relayOwnerAccount(tokens, "nobody")).toBeUndefined();
	});
});
