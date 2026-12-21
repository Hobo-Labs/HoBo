import assert from "node:assert/strict";
import { harness } from "../../../../packages/internal/providers/ci/gh-actions/test/fixtures.ts";
import { createHostedControlPlane } from "../../../../packages/internal/providers/ci/gh-actions/src/hosted-control.ts";
import { PROVIDER_SETTINGS_PATH } from "../../../../packages/internal/providers/ci/gh-actions/src/provider-settings.ts";
import { providerSettingsBlob } from "../../../../apps/relay/src/provider-settings.ts";
import { createMemoryBlobSdk } from "../../../../packages/internal/providers/data/vercel-blob/src/memory-sdk.ts";

const origin = "https://relay.example";
const h = harness();
try {
	const original = h.configuration.accounts[0];
	assert(original);
	h.configuration.accounts.push({
		...original,
		id: "account-b",
		offers: original.offers.map((o) => ({
			...o,
			id: "second",
			providerAccountId: "other",
		})),
	});
	const blob = providerSettingsBlob("test", origin, createMemoryBlobSdk());
	for (const providerSettings of [blob, undefined]) {
		const handler = createHostedControlPlane({
			relay: h.relay,
			store: h.ledger,
			github: h.api,
			publicOrigin: origin,
			assets: { workflow: "", bootstrap: "" },
			...(providerSettings ? { providerSettings } : {}),
			authenticate: (auth) => ({
				accountId: auth === "Bearer a" ? "account-a" : "account-b",
				installationIds: [10],
				scopes: ["policy:read", "policy:write"],
			}),
		});
		async function access(account: string, etag?: string) {
			const response = await handler(
				new Request(origin + PROVIDER_SETTINGS_PATH, {
					method: etag ? "PUT" : "GET",
					headers: {
						authorization: "Bearer " + account,
						"content-type": "application/json",
						"if-match": etag ?? "",
					},
					...(etag ? { body: JSON.stringify({ disconnect: "boat" }) } : {}),
				}),
			);
			assert(response);
			return response;
		}
		const a = await access("a");
		assert.equal(a.status, 200);
		const tag = a.headers.get("etag");
		assert(tag);
		assert.equal(
			(await access("b", tag)).status,
			409,
			"An edit opened on A must not apply to B",
		);
		assert.deepEqual((await (await access("b")).json()).disconnected, []);
		const results = await Promise.all([access("a", tag), access("a", tag)]);
		assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
		assert.deepEqual((await (await access("a")).json()).disconnected, ["boat"]);
		assert.deepEqual((await (await access("b")).json()).disconnected, []);
		console.log(
			"PASS switch, competing edits and fresh reads",
			providerSettings ? "Blob" : "SQLite",
		);
	}
} finally {
	h.ledger.close();
	h.store.close();
}
