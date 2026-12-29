import { expect, it } from "vitest";
import { encryptEncString } from "../src/platform/bitwarden-crypto.js";
import {
	bitwardenEndpoints,
	parseBitwardenApiKey,
	parseBitwardenDeviceId,
	parseBitwardenId,
} from "../src/platform/bitwarden-provision.js";
import {
	createBitwardenVaultSecretsPort,
	oldestNoteFirst,
} from "../src/platform/bitwarden-vault-port.js";
import { storeWriteUncertain } from "../src/store-failure.js";
import {
	API_KEY,
	fakeBitwarden,
	ORG_ID,
	OTHER_ORG_ID,
} from "./support/fake-bitwarden.js";

const server = fakeBitwarden();
const options = {
	endpoints: bitwardenEndpoints("us"),
	apiKey: parseBitwardenApiKey(API_KEY.clientId, API_KEY.clientSecret),
	deviceId: parseBitwardenDeviceId("8d0f3c2e-1b4a-4c5d-9e6f-7a8b9c0d1e2f"),
	organizationId: parseBitwardenId("organization", ORG_ID),
	collectionId: parseBitwardenId(
		"collection",
		"88888888-8888-4888-8888-888888888888",
	),
	organizationKey: server.orgKey,
};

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

it.each(["delayed", "absent"] as const)(
	"checks a created note with bounded reads when visibility is %s",
	async (visibility) => {
		server.ciphers.length = 0;
		const calls: string[] = [];
		const port = createBitwardenVaultSecretsPort({
			...options,
			fetch: async (input, init) => {
				const path = new URL(String(input)).pathname;
				if (path === "/ciphers/create" || calls.length > 0)
					calls.push(`${init?.method ?? "GET"} ${path}`);
				if (
					path === "/sync" &&
					calls.length &&
					(visibility === "absent" || calls.length < 4)
				)
					return Response.json({ ciphers: [] });
				return server.fetch(input, init);
			},
		});
		if (!port.createOnly) throw new Error("missing create operation");
		const save = port.createOnly("SETTING", "original");
		if (visibility === "absent")
			await expect(save).rejects.toThrow("did not list the created note");
		else
			expect(await save).toEqual({
				created: true,
				versionId: server.ciphers[0]?.revisionDate,
			});
		expect(calls).toEqual([
			"POST /ciphers/create",
			"GET /sync",
			"GET /sync",
			"GET /sync",
		]);
		expect(server.ciphers).toHaveLength(1);
	},
);

it.each(["put", "createOnly"] as const)(
	"%s confirms a lost create response only from one exact Bitwarden note, without replay or cleanup",
	async (operation) => {
		for (const mode of [
			"committed",
			"server error",
			"truncated reply",
			"uncommitted",
			"same plaintext",
			"re-encrypted name",
			"re-encrypted marker",
			"ownership removed",
			"duplicate",
			"competing note",
			"deleted",
			"wrong type",
			"wrong organization",
			"wrong collection",
			"extra collection",
			"invalid revision",
			"stale revision",
			"invalid id",
			"read failed",
			"read refused",
			"refused",
		]) {
			server.ciphers.length = 0;
			const calls: string[] = [];
			let redirect: RequestRedirect | undefined;
			const port = createBitwardenVaultSecretsPort({
				...options,
				fetch: async (input, init) => {
					const path = new URL(String(input)).pathname;
					if (path === "/ciphers/create" || calls.length > 0)
						calls.push(`${init?.method ?? "GET"} ${path}`);
					if (path !== "/ciphers/create") {
						if (mode === "read failed" && calls.length)
							throw new Error("offline");
						if (mode === "read refused" && calls.length)
							return new Response(null, { status: 401 });
						if (mode === "deleted" && calls.length)
							return Response.json({
								ciphers: server.ciphers.map((note) => ({
									...note,
									deletedDate: note.revisionDate,
								})),
							});
						return server.fetch(input, init);
					}
					redirect = init?.redirect;
					if (mode === "refused") return new Response(null, { status: 401 });
					if (mode === "uncommitted") throw new TypeError("connection lost");
					await server.fetch(input, init);
					const note = server.ciphers[0];
					if (!note) throw new Error("missing fixture");
					if (mode === "server error")
						return new Response(null, { status: 503 });
					if (mode === "truncated reply") return new Response("{");
					if (mode === "same plaintext")
						note.notes = encryptEncString("original", server.orgKey);
					if (mode === "re-encrypted name")
						note.name = encryptEncString("SETTING", server.orgKey);
					if (mode === "re-encrypted marker" && note.fields?.[0])
						note.fields[0].value = encryptEncString("hobo", server.orgKey);
					if (mode === "ownership removed") note.fields = null;
					if (mode === "duplicate")
						server.ciphers.push({ ...note, id: OTHER_ORG_ID });
					if (mode === "competing note")
						server.ciphers.push({
							...note,
							id: OTHER_ORG_ID,
							notes: encryptEncString("other", server.orgKey),
						});
					if (mode === "wrong type") note.type = 1;
					if (mode === "wrong organization") note.organizationId = OTHER_ORG_ID;
					if (mode === "wrong collection") note.collectionIds = [OTHER_ORG_ID];
					if (mode === "extra collection")
						note.collectionIds.push(OTHER_ORG_ID);
					if (mode === "invalid revision") note.revisionDate = "not a date";
					if (mode === "stale revision")
						note.revisionDate = new Date(
							Date.parse(note.creationDate) - 1,
						).toISOString();
					if (mode === "invalid id") note.id = "";
					throw new TypeError("connection lost");
				},
			});
			const write = port[operation];
			if (!write) throw new Error("missing write operation");
			const result = write("SETTING", "original");
			if (["committed", "server error", "truncated reply"].includes(mode)) {
				const saved = await result;
				const versionId = server.ciphers[0]?.revisionDate;
				expect(saved, mode).toEqual(
					operation === "createOnly"
						? { created: true, versionId }
						: { versionId },
				);
			} else {
				await expect(result, mode).rejects.toThrow();
			}
			expect(redirect, mode).toBe("error");
			expect(calls, mode).toEqual(
				mode === "refused"
					? ["POST /ciphers/create"]
					: ["POST /ciphers/create", "GET /sync"],
			);
		}
	},
);

it.each(["create", "update"] as const)(
	"retries only the confirmation read after a lost %s and a transient gateway failure",
	async (operation) => {
		for (const mode of ["restored", "unavailable", "changed", "refused"]) {
			server.ciphers.length = 0;
			const calls: string[] = [];
			const port = createBitwardenVaultSecretsPort({
				...options,
				fetch: async (input, init) => {
					const path = new URL(String(input)).pathname;
					if (
						operation === "create"
							? path === "/ciphers/create"
							: init?.method === "PUT"
					) {
						calls.push("write");
						await server.fetch(input, init);
						throw new TypeError("connection lost");
					}
					if (calls.length > 0) {
						calls.push(`${init?.method ?? "GET"} ${path}`);
						if (calls.length === 2) return new Response(null, { status: 502 });
						if (mode === "refused") return new Response(null, { status: 401 });
						if (calls.length === 3) return new Response(null, { status: 503 });
						if (mode === "unavailable")
							return new Response(null, { status: 504 });
						if (mode === "changed" && server.ciphers[0])
							server.ciphers[0].notes = encryptEncString(
								"replacement",
								server.orgKey,
							);
					}
					return server.fetch(input, init);
				},
			});
			if (operation === "update") await port.put("SETTING", "original");
			const save = port.put("SETTING", "replacement");
			if (mode === "restored")
				expect(await save).toEqual({
					versionId: server.ciphers[0]?.revisionDate,
				});
			else await expect(save, mode).rejects.toThrow();
			expect(calls, mode).toEqual([
				"write",
				...Array(mode === "refused" ? 2 : 3).fill("GET /sync"),
			]);
		}
	},
);

it("confirms only the exact Bitwarden update after a lost response without replaying it", async () => {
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
			...options,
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

it.each([400, 401, 403, 404, 405, 409, 412, 422, 408, 500])(
	"classifies a Bitwarden Vault response of %i without replaying the mutation",
	async (status) => {
		for (const operation of ["put", "createOnly"] as const) {
			server.ciphers.length = 0;
			let attempts = 0;
			const port = createBitwardenVaultSecretsPort({
				...options,
				fetch: async (input, init) => {
					if (
						init?.method === "PUT" ||
						(operation === "createOnly" &&
							new URL(String(input)).pathname === "/ciphers/create")
					) {
						attempts++;
						return new Response(null, { status });
					}
					return server.fetch(input, init);
				},
			});
			if (operation === "put") await port.put("SETTING", "initial");
			const write = port[operation];
			if (!write) throw new Error("missing write");
			await expect(
				write("SETTING", "new").catch((error) => {
					if (!(error instanceof Error)) throw error;
					return storeWriteUncertain(error);
				}),
			).resolves.toBe(status === 408 || status === 500);
			expect(attempts).toBe(1);
		}
	},
);

it("keeps a rejected cleanup uncertain after a competing Vault create", async () => {
	server.ciphers.length = 0;
	let cleanups = 0;
	const port = createBitwardenVaultSecretsPort({
		...options,
		fetch: async (input, init) => {
			if (init?.method === "DELETE") {
				cleanups++;
				return new Response(null, { status: 403 });
			}
			const result = await server.fetch(input, init);
			if (new URL(String(input)).pathname === "/ciphers/create") {
				const note = server.ciphers[0];
				if (!note) throw Error("missing note");
				server.ciphers.push({
					...note,
					id: "00000000-0000-4000-8000-000000000001",
					creationDate: "2020-01-01T00:00:00.000Z",
				});
			}
			return result;
		},
	});
	if (!port.createOnly) throw Error("missing create");
	await expect(
		port.createOnly("SETTING", "new").catch((error) => {
			if (!(error instanceof Error)) throw error;
			return storeWriteUncertain(error);
		}),
	).resolves.toBe(true);
	expect(cleanups).toBe(1);
});
