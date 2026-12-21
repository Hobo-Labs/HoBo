import { PROVIDER_SETTINGS_PATH } from "@hobo/ci-gh-actions";
import { buildRunnerIntegration } from "@hobo/ci-gh-actions/runner-integrations";
import { createMemoryBlobSdk } from "@hobo/data-vercel-blob";
import { expect, it } from "vitest";
import { providerLogin } from "../src/provider-login.js";
import { providerSettingsBlob } from "../src/provider-settings.js";
import { ORIGIN, openStatelessRelay } from "./stateless-harness.js";

it("retains provider settings across hosted instances and owner credentials", async () => {
	const sdk = createMemoryBlobSdk();
	async function session() {
		const providerSettings = providerSettingsBlob("store_test", ORIGIN, sdk);
		const h = await openStatelessRelay({ providerSettings });
		return (method = "GET", etag = "") =>
			h.relay.handle(
				new Request(ORIGIN + PROVIDER_SETTINGS_PATH, {
					method,
					headers: {
						authorization: `Bearer ${h.token}`,
						"content-type": "application/json",
						"if-match": etag,
					},
					body:
						method === "PUT"
							? JSON.stringify({
									integration: buildRunnerIntegration("heaven"),
								})
							: null,
				}),
			);
	}
	const first = await session();
	const initial = await first();
	expect(initial.status).toBe(200);
	const revision = initial.headers.get("etag") ?? "";
	expect((await first("PUT", revision)).status).toBe(200);
	const second = await session();
	expect(await (await second()).json()).toMatchObject({
		integrations: [{ provider: "heaven" }],
	});
	expect((await second("PUT", revision)).status).toBe(409);
	expect(
		await providerSettingsBlob("store_test", ORIGIN, sdk).read("another"),
	).toBeUndefined();
});
it("keeps device sign-in tokens out of browser responses and denies cross-origin control", async () => {
	const handle = providerLogin(ORIGIN, {
		async handle(r) {
			if (r.url.endsWith("/token"))
				return Response.json({ session_token: "sealed", expires_in: 300 });
			expect(r.headers.get("authorization")).toBe("Bearer sealed");
			return Response.json({ token: "scoped" });
		},
	});
	const headers = { origin: ORIGIN, "x-hobo-owner-control": "1" };
	const result = await handle(
		new Request(`${ORIGIN}/ci/providers/token`, {
			method: "POST",
			headers,
			body: "{}",
		}),
	);
	if (!(result instanceof Response)) throw Error("missing session");
	expect(result.status).toBe(204);
	expect(await result.text()).toBe("");
	const cookie = result.headers.get("set-cookie") ?? "";
	expect(cookie).toContain("HttpOnly");
	const read = (origin: string) =>
		handle(
			new Request(ORIGIN + PROVIDER_SETTINGS_PATH, {
				headers: { ...headers, origin, cookie },
			}),
		);
	expect((await read(ORIGIN)).headers.get("authorization")).toBe(
		"Bearer scoped",
	);
	expect(await read("https://other.example")).toMatchObject({ status: 403 });
});

it("replays only committed snapshots across concurrent edits and repeated settings", async () => {
	const sdk = createMemoryBlobSdk();
	const first = providerSettingsBlob("store_test", ORIGIN, sdk);
	const second = providerSettingsBlob("store_test", ORIGIN, sdk);
	const body = (name: string) =>
		JSON.stringify({ integrations: [], disconnected: [name] });
	const initial = body("tuist");
	expect(await first.write("owner", initial, undefined)).toBe(true);
	const version = (await first.read("owner"))?.version;
	const results = await Promise.all([
		first.write("owner", body("boat"), version),
		second.write("owner", body("jog"), version),
	]);
	expect(results.filter(Boolean)).toHaveLength(1);
	const winner = results[0] ? body("boat") : body("jog");
	const saved = await second.read("owner");
	expect(saved?.body).toBe(winner);
	expect(await second.write("owner", initial, saved?.version)).toBe(true);
	expect(await first.write("owner", body("depot"), version)).toBe(false);
	const snapshots: string[] = [];
	for await (const state of first.history("owner")) snapshots.push(state);
	expect(snapshots).toEqual([initial, winner, initial]);
});

it.each([false, true])(
	"acknowledges exactly one identical save per version with lost replies %s",
	async (loseReply) => {
		const sdk = createMemoryBlobSdk({
			loseReplyWhen: (method) => loseReply && method === "put",
		});
		const first = providerSettingsBlob("store_test", ORIGIN, sdk);
		const second = providerSettingsBlob("store_test", ORIGIN, sdk);
		const body = JSON.stringify({ integrations: [], disconnected: [] });
		const race = (version?: string) =>
			Promise.all([
				first.write("owner", body, version),
				second.write("owner", body, version),
			]);
		expect((await race()).filter(Boolean)).toHaveLength(1);
		const saved = await first.read("owner");
		expect(saved?.body).toBe(body);
		expect((await race(saved?.version)).filter(Boolean)).toHaveLength(1);
		expect(await second.write("owner", body, saved?.version)).toBe(false);
		const snapshots: string[] = [];
		for await (const state of second.history("owner")) snapshots.push(state);
		expect(snapshots).toEqual([body, body]);
	},
);
