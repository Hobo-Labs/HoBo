import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createCiRelayClient } from "../src/client.js";
import { createHostedControlPlane } from "../src/hosted-control.js";
import { providerPairing } from "../src/provider-pairing.js";
import { PROVIDER_SETTINGS_PATH as path } from "../src/provider-settings.js";
import {
	buildRunnerIntegration,
	RUNNER_INTEGRATION_PROVIDERS,
} from "../src/runner-integrations.js";
import { harness, queued, signed } from "./fixtures.js";
import { hostedControl, requireRoute } from "./support/hosted-control-world.js";
import { loadPackagePact, pactWorlds } from "./support/pact-world.js";

function relayTransport(
	handler: ReturnType<typeof createHostedControlPlane>,
): typeof fetch {
	return async (input, init) =>
		requireRoute(await handler(new Request(input, init)));
}
function editor() {
	const world = hostedControl();
	async function edit(
		change:
			| { disconnect: string }
			| { integration: ReturnType<typeof buildRunnerIntegration> },
		revision?: string,
	) {
		const tag = revision ?? (await world.request(path)).headers.get("etag");
		if (!tag) throw Error("missing provider revision");
		return requireRoute(
			await world.handler(
				new Request(`https://relay.example${path}`, {
					method: "PUT",
					headers: {
						authorization: "Bearer admin",
						"if-match": tag,
						"content-type": "application/json",
					},
					body: JSON.stringify(change),
				}),
			),
		);
	}
	return { ...world, edit };
}
it("saves all provider ceremonies through separate relay clients and rejects stale edits", async () => {
	const { handler, request, edit } = editor();
	const client = () =>
		createCiRelayClient({
			origin: "https://relay.example",
			accountToken: () => "admin",
			fetch: relayTransport(handler),
		});
	const initial = (await client().providerSettings()).match;
	for (const provider of RUNNER_INTEGRATION_PROVIDERS)
		await client().saveIntegration(buildRunnerIntegration(provider));
	const saved = await client().providerSettings();
	expect(saved.integrations.map((entry) => entry.provider)).toEqual([
		...RUNNER_INTEGRATION_PROVIDERS,
	]);
	expect((await edit({ disconnect: "depot" }, initial)).status).toBe(409);
	expect((await request(path, "GET", "observer")).status).toBe(403);
	expect((await request(path, "GET", "missing-account")).status).toBe(404);
	expect((await request(path, "GET", "other")).status).toBe(401);
});
it("refuses unexpected fields, raw credentials and forged account IDs", async () => {
	const { edit } = editor();
	const integration = buildRunnerIntegration("depot");
	for (const change of [
		{ integration, accountId: "other" },
		{ integration: { ...integration, token: "x" } },
		{ integration: { ...integration, id: `ghp_${"a".repeat(32)}` } },
	]) {
		const r = await edit(change);
		expect(r.status).toBe(400);
		expect(await r.text()).not.toContain("ghp_");
	}
});
it("keeps settings after restart and enforces organization, pause and disconnect at reservation", async () => {
	const dir = mkdtempSync(join(tmpdir(), "provider-account-"));
	const file = join(dir, "ci.sqlite");
	async function session(
		action: (
			client: ReturnType<typeof createCiRelayClient>,
			h: ReturnType<typeof harness>,
		) => Promise<void>,
	) {
		const h = harness(file);
		try {
			const control = createHostedControlPlane({
				relay: h.relay,
				store: h.ledger,
				github: h.api,
				authenticate: () => ({
					accountId: "account-a",
					scopes: ["policy:read", "policy:write"],
					installationIds: [10],
				}),
				publicOrigin: "https://relay.example",
				assets: { bootstrap: "", workflow: "" },
			});
			await action(
				createCiRelayClient({
					origin: "https://relay.example",
					accountToken: () => "admin",
					fetch: relayTransport(control),
				}),
				h,
			);
		} finally {
			h.ledger.close();
			h.store.close();
		}
	}
	try {
		const base = buildRunnerIntegration("blacksmith");
		await session(async (client) => {
			await client.saveIntegration({
				...base,
				enabled: true,
				organization: "other",
			});
		});
		await session(async (client, h) => {
			expect(
				(await client.providerSettings()).integrations[0]?.organization,
			).toBe("other");
			async function attempt(id: number) {
				const event = signed(queued(id));
				await h.relay.webhook(event.body, event.signature, "workflow_job");
				return h.store.all().some((lease) => lease.jobId === id);
			}
			expect(await attempt(1)).toBe(false);
			await client.saveIntegration({ ...base, enabled: false });
			expect(await attempt(2)).toBe(false);
			await client.saveIntegration({
				...base,
				organization: "org",
				enabled: true,
			});
			expect(await attempt(3)).toBe(true);
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("reports only online provider labels from the caller's connected installation", async () => {
	const { request, github } = hostedControl();
	const query = `${path}?repositoryId=101&provider=runs-on`;
	let calls = 0;
	github.request = async (installationId, url) => {
		calls++;
		expect(installationId).toBe(10);
		expect(url).toBe("/repos/org/repo/actions/runners?per_page=100");
		return Response.json({
			runners: [
				{
					status: "online",
					labels: [
						{ name: "internal-host" },
						{ name: "runs-on=13/runner=2cpu-linux-x64" },
					],
				},
				{
					status: "offline",
					labels: [{ name: "runs-on=13/runner=8cpu-linux-x64" }],
				},
			],
		});
	};
	expect((await request(query, "GET", "neighbor")).status).toBe(404);
	expect((await request(`${path}?repositoryId=202&provider=boat`)).status).toBe(
		404,
	);
	expect(await (await request(query)).json()).toEqual({
		online: ["runs-on-2cpu-linux-x64"],
		sampled: 2,
	});
	expect(calls).toBe(1);
});

it("disconnects without removing trusted offers or allowing legacy fallback", async () => {
	const { request, h, edit } = editor();
	expect((await edit({ disconnect: "blacksmith" })).status).toBe(200);
	expect(await (await request(path)).json()).toMatchObject({
		integrations: [],
		disconnected: ["blacksmith"],
	});
	expect(
		h.store.configuration()?.configuration?.accounts[0]?.offers[0]?.enabled,
	).toBe(true);
	const event = signed(queued(50));
	await h.relay.webhook(event.body, event.signature, "workflow_job");
	expect(h.store.all()).toHaveLength(0);
});

it("pairs only once, rejects other origins and expires the browser session", async () => {
	const origin = "https://relay.example";
	let now = 0;
	const pair = providerPairing(
		origin,
		(authorization) =>
			authorization === "Bearer test"
				? { accountId: "acme", installationIds: [], scopes: ["policy:read"] }
				: undefined,
		() => now,
	);
	const headers = { origin, "x-hobo-owner-control": "1" };
	const login = await pair(
		new Request(`${origin}/ci/providers/login`, { method: "POST", headers }),
	);
	if (!(login instanceof Response)) throw Error("missing login");
	const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
	const { code } = await login.json();
	const approve = () =>
		pair(
			new Request(`${origin}/ci/providers/pair`, {
				method: "POST",
				headers: { authorization: "Bearer test", "x-hobo-pair": code },
			}),
		);
	const read = (site = origin) =>
		pair(
			new Request(origin + path, {
				headers: { ...headers, cookie, origin: site },
			}),
		);
	expect(await read()).toMatchObject({ status: 401 });
	expect(await approve()).toMatchObject({ status: 204 });
	expect(await approve()).toMatchObject({ status: 410 });
	expect(await read("https://other.example")).toMatchObject({ status: 403 });
	expect((await read()).headers.get("authorization")).toBe("Bearer test");
	now = 900001;
	expect(await read()).toMatchObject({ status: 401 });
});

it.each([200, 409])(
	"sends the read revision on save and handles status %i",
	async (status) => {
		const pact = loadPackagePact("provider-settings.pact.json");
		const worlds = pactWorlds();
		const world = worlds.open({
			...pact,
			interactions: pact.interactions.filter(
				(item) =>
					item.request.method === "GET" || item.response.status === status,
			),
		});
		const client = createCiRelayClient({
			origin: "https://relay.example",
			accountToken: () => "admin",
			fetch: world.fetchImpl,
		});
		const save = client.saveIntegration(buildRunnerIntegration("tuist"));
		if (status === 200)
			await expect(save).resolves.toMatchObject({
				provider: "tuist",
				enabled: false,
			});
		else await expect(save).rejects.toMatchObject({ status: 409 });
		expect(world.calls.map((call) => call.method)).toEqual(["GET", "PUT"]);
		worlds.assertHonoured();
	},
);
