import { expect, it } from "vitest";

import { encryptEncString } from "../src/bitwarden-crypto.js";
import {
	bitwardenEndpoints,
	parseBitwardenApiKey,
	parseBitwardenDeviceId,
	parseBitwardenId,
} from "../src/bitwarden-provision.js";
import {
	createBitwardenVaultSecretsPort,
	oldestNoteFirst,
} from "../src/bitwarden-vault-port.js";
import { API_KEY, fakeBitwarden, ORG_ID } from "./support/fake-bitwarden.js";

it("orders notes the same whatever order the server lists them in, even with an unreadable date", () => {
	const notes = [
		{ id: "c", creationDate: "2026-11-16T12:00:01Z" },
		{ id: "b", creationDate: "not a date" },
		{ id: "a", creationDate: "2026-11-16T12:00:02Z" },
	];
	const orders = [
		[0, 1, 2],
		[0, 2, 1],
		[1, 0, 2],
		[1, 2, 0],
		[2, 0, 1],
		[2, 1, 0],
	].map((order) =>
		order
			.map((at) => notes[at] ?? notes[0])
			.sort(oldestNoteFirst)
			.map((note) => note.id),
	);
	for (const order of orders) expect(order).toEqual(["c", "a", "b"]);
});

it("confirms only the exact Bitwarden update after a lost response without replaying it", async () => {
	const server = fakeBitwarden();
	for (const mode of [
		"committed",
		"uncommitted",
		"same plaintext",
		"re-encrypted name",
		"other note",
		"duplicate",
		"ownership removed",
		"unchanged revision",
		"stale revision",
		"read failed",
		"wrong acknowledgement",
		"refused",
	]) {
		server.ciphers.length = 0;
		let updates = 0;
		let confirmations = 0;
		const port = createBitwardenVaultSecretsPort({
			endpoints: bitwardenEndpoints("us"),
			apiKey: parseBitwardenApiKey(API_KEY.clientId, API_KEY.clientSecret),
			deviceId: parseBitwardenDeviceId("8d0f3c2e-1b4a-4c5d-9e6f-7a8b9c0d1e2f"),
			organizationId: parseBitwardenId("organization", ORG_ID),
			collectionId: parseBitwardenId(
				"collection",
				"88888888-8888-4888-8888-888888888888",
			),
			organizationKey: server.orgKey,
			fetch: async (input, init) => {
				if (init?.method !== "PUT") {
					if (updates) confirmations++;
					if (mode === "read failed" && updates) throw new Error("offline");
					return server.fetch(input, init);
				}
				updates++;
				if (mode === "refused") return new Response(null, { status: 401 });
				const note = server.ciphers[0];
				if (!note) throw new Error("missing fixture");
				const before = note.revisionDate;
				if (mode !== "uncommitted") await server.fetch(input, init);
				if (mode === "same plaintext")
					note.notes = encryptEncString("updated", server.orgKey);
				if (mode === "re-encrypted name")
					note.name = encryptEncString("SETTING", server.orgKey);
				if (mode === "other note") note.id = "other";
				if (mode === "duplicate") server.ciphers.push({ ...note, id: "other" });
				if (mode === "ownership removed") note.fields = null;
				if (mode === "unchanged revision") note.revisionDate = before;
				if (mode === "stale revision")
					note.revisionDate = new Date(Date.parse(before) - 1).toISOString();
				if (mode === "wrong acknowledgement")
					return Response.json({ ...note, id: "other" });
				throw new TypeError("connection lost");
			},
		});
		await port.put("SETTING", "original");
		const update = port.put("SETTING", "updated");
		if (mode === "committed") {
			const result = await update;
			expect(confirmations).toBe(1);
			expect(await port.access("SETTING")).toMatchObject({
				material: "updated",
				versionId: result.versionId,
			});
		} else {
			await expect(update, mode).rejects.toThrow();
			expect(confirmations, mode).toBe(
				mode === "wrong acknowledgement" || mode === "refused" ? 0 : 1,
			);
		}
		expect(updates, mode).toBe(1);
	}
});
