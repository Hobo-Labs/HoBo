import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { constantTimeEqual } from "@hobo/core/constant-time";
import type { SecretsAccessResult, SecretsPort } from "@hobo/identity-core";
import { BitwardenError } from "@hobo/secrets-bitwarden";
import { z } from "zod";

import {
	decryptEncString,
	encryptEncString,
	symmetricKey,
} from "./bitwarden-crypto.js";
import {
	type BitwardenApiKey,
	type BitwardenDeviceId,
	type BitwardenEndpoints,
	type BitwardenId,
	bitwardenSignIn,
} from "./bitwarden-provision.js";

export interface BitwardenVaultPortOptions {
	readonly endpoints: BitwardenEndpoints;
	readonly apiKey: BitwardenApiKey;
	readonly deviceId: BitwardenDeviceId;
	readonly organizationId: BitwardenId;
	readonly collectionId: BitwardenId;
	/** The organization key (64 bytes). The port never prints or stores it. */
	readonly organizationKey: Buffer;
	readonly fetch: typeof fetch;
}

const SECURE_NOTE = 2;
const TEXT_FIELD = 0;
const MARK = { name: "managed-by", value: "hobo" } as const;

const cipherField = z.object({
	type: z.number(),
	name: z.string().nullish(),
	value: z.string().nullish(),
	linkedId: z.number().nullish(),
});
type CipherField = z.infer<typeof cipherField>;

const syncCiphers = z.object({
	ciphers: z.array(
		z.object({
			id: z.string(),
			type: z.number(),
			organizationId: z.string().nullish(),
			collectionIds: z.array(z.string()).nullish(),
			name: z.string().nullish(),
			notes: z.string().nullish(),
			key: z.string().nullish(),
			fields: z.array(cipherField).nullish(),
			revisionDate: z.string(),
			creationDate: z.string().nullish(),
			deletedDate: z.string().nullish(),
		}),
	),
});
const savedCipher = z.object({ id: z.string(), revisionDate: z.string() });
const createdCipher = z.object({
	id: z.guid(),
	revisionDate: z.iso.datetime({ offset: true }),
});
const signedIn = z.object({ access_token: z.string().min(1) });

class WriteRefused extends Error {
	constructor(
		operation: "update" | "create",
		readonly status: number,
	) {
		super(`Bitwarden refused the ${operation} (HTTP ${status}).`);
	}
}

export function vaultWriteRefused(error: Error): boolean {
	return (
		error instanceof WriteRefused &&
		[400, 401, 403, 404, 405, 409, 412, 422].includes(error.status)
	);
}

type SyncPurpose = "read" | "confirm";

interface EncryptedNote {
	readonly name: string;
	readonly notes: string;
	readonly fields: readonly CipherField[];
}

interface Note {
	readonly id: string;
	readonly name: string;
	readonly revisionDate: string;
	readonly creationDate: string;
	/** Decrypt the value only when it is read. */
	readonly value: () => string;
	readonly fields: () => readonly CipherField[];
	readonly collectionCount: number;
	readonly matches: (request: EncryptedNote) => boolean;
}

function createdAt(note: Pick<Note, "creationDate">): number {
	const at = Date.parse(note.creationDate);
	return Number.isFinite(at) ? at : Number.POSITIVE_INFINITY;
}

export function oldestNoteFirst(
	a: Pick<Note, "id" | "creationDate">,
	b: Pick<Note, "id" | "creationDate">,
): number {
	const first = createdAt(a);
	const second = createdAt(b);
	if (first !== second) return first < second ? -1 : 1;
	return a.id.localeCompare(b.id);
}

export function createBitwardenVaultSecretsPort(
	options: BitwardenVaultPortOptions,
): SecretsPort {
	const orgKey = symmetricKey(options.organizationKey);
	const { endpoints } = options;
	const device = {
		"Device-Type": "25",
		"Device-Identifier": options.deviceId,
		"Bitwarden-Client-Name": "cli",
		"Bitwarden-Client-Version": "2026.1.0",
	};
	let bearer: string | undefined;

	const signIn = async () => {
		const response = await bitwardenSignIn(
			endpoints,
			options.apiKey,
			options.deviceId,
			options.fetch,
		);
		if (!response.ok)
			throw new Error(
				`The Bitwarden server refused the personal API key (HTTP ${response.status}).`,
			);
		bearer = signedIn.parse(await response.json()).access_token;
		return bearer;
	};

	const call = async <T>(
		schema: z.ZodType<T>,
		path: string,
		init: RequestInit = {},
		purpose: SyncPurpose = "read",
	): Promise<T> => {
		const write = init.method === "PUT" || init.method === "POST";
		const confirming =
			purpose === "confirm" &&
			(init.method ?? "GET") === "GET" &&
			path === "/sync?excludeDomains=true";
		const attempts = confirming ? 3 : 2;
		for (let attempt = 0; attempt < attempts; attempt++) {
			const token = bearer ?? (await signIn());
			const headers = new Headers(init.headers);
			headers.set("Accept", "application/json");
			headers.set("Authorization", `Bearer ${token}`);
			for (const [name, value] of Object.entries(device))
				headers.set(name, value);
			const response = await options.fetch(`${endpoints.api}${path}`, {
				...init,
				headers,
			});
			if (
				confirming &&
				[502, 503, 504].includes(response.status) &&
				attempt + 1 < attempts
			) {
				await response.body?.cancel().catch(() => undefined);
				await delay(50 * (attempt + 1));
				continue;
			}
			if (response.status === 401) {
				if (bearer && constantTimeEqual(bearer, token)) bearer = undefined;
				if (!write && purpose !== "confirm" && attempt === 0) continue;
			}
			if (write && response.status >= 400 && response.status < 500)
				throw new WriteRefused(
					init.method === "PUT" ? "update" : "create",
					response.status,
				);
			if (!response.ok)
				throw new Error(
					`The Bitwarden server refused ${init.method ?? "GET"} ${path} (HTTP ${response.status}).`,
				);
			const text = await response.text();
			return schema.parse(text === "" ? undefined : JSON.parse(text));
		}
		throw new Error("The Bitwarden server refused the session.");
	};

	const decrypt = (text: string, key: Buffer) =>
		decryptEncString(text, key).toString("utf8");

	const notes = async (purpose?: SyncPurpose): Promise<readonly Note[]> => {
		const sync = await call(
			syncCiphers,
			"/sync?excludeDomains=true",
			{ redirect: "error" },
			purpose,
		);
		const out: Note[] = [];
		for (const cipher of sync.ciphers) {
			if (
				cipher.type !== SECURE_NOTE ||
				cipher.deletedDate ||
				cipher.organizationId?.toLowerCase() !== options.organizationId ||
				!cipher.collectionIds?.some(
					(id) => id.toLowerCase() === options.collectionId,
				) ||
				!cipher.name
			)
				continue;
			// A note another client saved may carry its own key, wrapped in the
			// organization key.
			const key = cipher.key
				? symmetricKey(decryptEncString(cipher.key, orgKey))
				: orgKey;
			const encryptedNotes = cipher.notes ?? undefined;
			out.push({
				id: cipher.id,
				name: decrypt(cipher.name, key),
				revisionDate: cipher.revisionDate,
				creationDate: cipher.creationDate ?? cipher.revisionDate,
				collectionCount: cipher.collectionIds.length,
				matches: (request) =>
					cipher.name === request.name &&
					encryptedNotes === request.notes &&
					isDeepStrictEqual(cipher.fields, request.fields),
				value: () =>
					encryptedNotes === undefined ? "" : decrypt(encryptedNotes, key),
				fields: () =>
					(cipher.fields ?? []).map((field) => ({
						...field,
						name: field.name ? decrypt(field.name, key) : field.name,
						value: field.value ? decrypt(field.value, key) : field.value,
					})),
			});
		}
		return out;
	};

	const named = async (name: string, purpose?: SyncPurpose) =>
		(await notes(purpose))
			.filter((note) => note.name === name)
			.sort(oldestNoteFirst);

	const find = async (name: string) => (await named(name))[0];

	const confirmedNote = async (name: string, request: EncryptedNote) => {
		const [current, duplicate] = await named(name, "confirm");
		return !duplicate && current?.matches(request) ? current : undefined;
	};

	const notFound: SecretsAccessResult = {
		status: "denied",
		reason: "No such secret in the collection.",
		code: "secret-not-found",
	};

	const read = (name: string, note: Note): SecretsAccessResult => ({
		status: "ok",
		valueRef: `bitwarden-vault://${options.organizationId}/${options.collectionId}/${encodeURIComponent(name)}`,
		material: note.value(),
		versionId: note.revisionDate,
		source: "provider-federation",
	});

	const body = (
		name: string,
		value: string,
		fields: readonly CipherField[],
	) => ({
		type: SECURE_NOTE,
		organizationId: options.organizationId,
		name: encryptEncString(name, orgKey),
		notes: encryptEncString(value, orgKey),
		secureNote: { type: 0 },
		fields: fields.map((field) => ({
			...field,
			name: field.name ? encryptEncString(field.name, orgKey) : field.name,
			value: field.value ? encryptEncString(field.value, orgKey) : field.value,
		})),
		folderId: null,
		favorite: false,
		reprompt: 0,
	});

	const createNote = async (name: string, value: string) => {
		const cipher = body(name, value, [{ type: TEXT_FIELD, ...MARK }]);
		try {
			const saved = await call(createdCipher, "/ciphers/create", {
				method: "POST",
				redirect: "error",
				headers: { "Content-Type": "application/json; charset=utf-8" },
				body: JSON.stringify({ cipher, collectionIds: [options.collectionId] }),
			});
			return { saved, winner: undefined };
		} catch (error) {
			if (error instanceof WriteRefused) throw error;
			const current = await confirmedNote(name, cipher);
			if (current?.collectionCount !== 1) throw error;
			const receipt = createdCipher.safeParse(current);
			if (
				!receipt.success ||
				!(Date.parse(receipt.data.revisionDate) >= createdAt(current))
			)
				throw error;
			return { saved: receipt.data, winner: current };
		}
	};

	const create = async (name: string, value: string) => {
		const { saved } = await createNote(name, value);
		return { versionId: saved.revisionDate };
	};

	const requireOwnNotes = (operation: string, found: readonly Note[]): void => {
		const foreign = found.filter(
			(note) =>
				!note
					.fields()
					.some(
						(field) => field.name === MARK.name && field.value === MARK.value,
					),
		);
		if (foreign.length === 0) return;
		const list = foreign
			.map((note) => `"${note.name}" (${note.id})`)
			.join(", ");
		throw new BitwardenError(
			operation,
			"ownership-unproven",
			`Bitwarden already has these secure notes without a custom field "${MARK.name}" with the value "${MARK.value}", so HoBo left them unchanged: ${list}. Add that text field to each to hand it to HoBo, or rename it.`,
		);
	};

	return {
		id: `bitwarden-vault:${options.organizationId}/${options.collectionId}`,
		kind: "bitwarden",
		async put(name, value) {
			const existing = await find(name);
			if (existing === undefined) return create(name, value);
			requireOwnNotes("update secret", [existing]);
			const update = body(name, value, existing.fields());
			let saved: z.infer<typeof savedCipher>;
			try {
				saved = await call(savedCipher, `/ciphers/${existing.id}`, {
					method: "PUT",
					redirect: "error",
					headers: { "Content-Type": "application/json; charset=utf-8" },
					body: JSON.stringify({
						...update,
						lastKnownRevisionDate: existing.revisionDate,
					}),
				});
			} catch (error) {
				if (error instanceof WriteRefused) throw error;
				const current = await confirmedNote(name, update);
				if (
					!current ||
					current.id !== existing.id ||
					!(
						Date.parse(current.revisionDate) > Date.parse(existing.revisionDate)
					)
				)
					throw error;
				return { versionId: current.revisionDate };
			}
			if (saved.id !== existing.id)
				throw new Error(
					"Bitwarden acknowledged an update to a different note.",
				);
			return { versionId: saved.revisionDate };
		},
		async proveWritable(names) {
			const wanted = new Set(names);
			const oldest = new Map<string, Note>();
			for (const note of [...(await notes())].sort(oldestNoteFirst))
				if (wanted.has(note.name) && !oldest.has(note.name))
					oldest.set(note.name, note);
			requireOwnNotes("check secrets", [...oldest.values()]);
		},
		async access(name) {
			const note = await find(name);
			return note === undefined ? notFound : read(name, note);
		},
		async accessVersion(name, versionId) {
			const note = await find(name);
			if (note === undefined) return notFound;
			return note.revisionDate === versionId
				? read(name, note)
				: {
						status: "denied",
						reason: "Bitwarden keeps only the current revision of an item.",
						code: "secret-version-not-found",
					};
		},
		async listVersions(name) {
			const note = await find(name);
			return note === undefined ? [] : [note.revisionDate];
		},
		async createOnly(name, value) {
			if ((await find(name)) !== undefined) return { created: false };
			const { saved, winner: confirmed } = await createNote(name, value);
			let winner = confirmed ?? (await find(name));
			for (const delayMs of [50, 100]) {
				if (winner !== undefined) break;
				await delay(delayMs);
				winner = await find(name);
			}
			if (winner === undefined)
				throw new Error("The Bitwarden server did not list the created note.");
			if (winner.id === saved.id)
				return { created: true, versionId: saved.revisionDate };
			await call(z.unknown(), `/ciphers/${saved.id}`, { method: "DELETE" });
			return { created: false };
		},
	};
}
