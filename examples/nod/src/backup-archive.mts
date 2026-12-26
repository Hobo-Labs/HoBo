import {
	createCipheriv,
	createDecipheriv,
	createHash,
	hkdfSync,
	type KeyObject,
	randomBytes,
} from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";

import {
	parseBackupArchiveHeader,
	parseBackupManifest,
} from "./_generated/cue/nod_backup/parse.js";
import type {
	BackupArchiveHeader,
	BackupManifest,
} from "./_generated/cue/nod_backup/types.js";

export type { BackupManifest };
export type BackupItemName = keyof BackupManifest["items"];
export type Bytes = AsyncIterable<Uint8Array>;
export type Digest = `sha256:${string}`;

export type ReceiveItem = (
	name: BackupItemName,
	bytes: number,
	content: Bytes,
) => Promise<void>;

export const completeMarker = "nod-self-host-backup-v1\n";

export const backupItems = [
	".env",
	"postgres.dump",
	"server-data.tar.gz",
	"workspace-data.tar.gz",
	"workspace-tools.tar.gz",
	"browser-data.tar.gz",
	"source-commit",
	"complete",
] as const satisfies readonly BackupItemName[];

const format = "hobo-nod-backup";
const chunkBytes = 1024 * 1024;
const tagBytes = 16;
const lengthBytes = 4;
const headerLimit = 4096;
const manifestLimit = 65_536;
const settingsLimit = 65_536;

const digestOf = (...parts: (string | Uint8Array)[]): Digest => {
	const hash = createHash("sha256");
	for (const part of parts) hash.update(part);
	return `sha256:${hash.digest("hex")}`;
};

const damaged = (cause?: unknown) =>
	new Error(
		"This backup is damaged or incomplete. Keep it for inspection and use another backup.",
		{ cause },
	);

const keyId = (key: KeyObject) =>
	digestOf("hobo nod backup key\0", key.export());

export const vaultKeyFingerprint = (vaultKey: string) =>
	digestOf("hobo nod vault key\0", vaultKey);

function archiveKey(key: KeyObject, header: Uint8Array, salt: string) {
	if (key.type !== "secret" || key.symmetricKeySize !== 32)
		throw new Error("The backup key must be 32 bytes.");
	const info = createHash("sha256").update(header).digest();
	return Buffer.from(
		hkdfSync("sha256", key, Buffer.from(salt, "hex"), info, 32),
	);
}

function chunkNonce(index: number, last: boolean) {
	const nonce = Buffer.alloc(12);
	nonce.writeBigUInt64BE(BigInt(index), 3);
	nonce.writeUInt8(last ? 1 : 0, 11);
	return nonce;
}

function framed(value: BackupArchiveHeader | BackupManifest) {
	const json = Buffer.from(JSON.stringify(value));
	const length = Buffer.alloc(lengthBytes);
	length.writeUInt32BE(json.length);
	return Buffer.concat([length, json]);
}

async function* inChunks(source: Bytes, size: number) {
	let held: Uint8Array[] = [];
	let count = 0;
	for await (const bytes of source) {
		let rest = bytes;
		while (count + rest.length > size) {
			const taken = rest.subarray(0, size - count);
			yield { bytes: Buffer.concat([...held, taken]), last: false };
			rest = rest.subarray(taken.length);
			held = [];
			count = 0;
		}
		held.push(rest);
		count += rest.length;
	}
	yield { bytes: Buffer.concat(held), last: true };
}

function reader(source: Bytes) {
	const iterator = source[Symbol.asyncIterator]();
	let rest: Uint8Array = Buffer.alloc(0);
	async function next(limit = Number.POSITIVE_INFINITY) {
		while (!rest.length) {
			const { done, value } = await iterator.next();
			if (done) return undefined;
			rest = value;
		}
		const taken = rest.subarray(0, limit);
		rest = rest.subarray(taken.length);
		return taken;
	}
	async function* take(count: number) {
		for (let left = count; left > 0; ) {
			const bytes = await next(left);
			if (!bytes) throw damaged();
			left -= bytes.length;
			yield bytes;
		}
	}
	return {
		take,
		async frame(limit: number) {
			const length = await buffer(take(lengthBytes));
			const size = length.readUInt32BE();
			if (size > limit) throw damaged();
			const json = await buffer(take(size));
			return {
				raw: Buffer.concat([length, json]),
				value: JSON.parse(json.toString("utf8")) as unknown,
			};
		},
		async *remaining() {
			for (let bytes = await next(); bytes; bytes = await next()) yield bytes;
		},
		close: async () => {
			await iterator.return?.();
		},
	};
}

async function readHeader(input: ReturnType<typeof reader>) {
	try {
		const { raw, value } = await input.frame(headerLimit);
		return { raw, header: parseBackupArchiveHeader(value) };
	} catch (cause) {
		throw new Error("This file is not a Nod backup made by HoBo.", { cause });
	}
}

export async function readBackupKeyReference(source: Bytes) {
	const input = reader(source);
	try {
		const { header } = await readHeader(input);
		return { keyRef: header.keyRef, keyId: header.keyId };
	} finally {
		await input.close();
	}
}

async function* itemBytes(
	manifest: BackupManifest,
	read: (name: BackupItemName) => Bytes,
) {
	for (const name of backupItems) {
		const item = manifest.items[name];
		const hash = createHash("sha256");
		let bytes = 0;
		for await (const part of read(name)) {
			hash.update(part);
			bytes += part.length;
			yield part;
		}
		if (bytes !== item.bytes || `sha256:${hash.digest("hex")}` !== item.sha256)
			throw new Error(`${name} changed while it was being backed up.`);
	}
}

function requireRevision(manifest: BackupManifest) {
	const { sha256 } = manifest.items["source-commit"];
	if (sha256 !== digestOf(`${manifest.revision}\n`))
		throw new Error("The backup's source-commit names another Nod revision.");
}

export async function sealBackup(
	path: string,
	{
		key,
		keyRef,
		manifest: value,
		read,
	}: {
		readonly key: KeyObject;
		readonly keyRef: string;
		readonly manifest: BackupManifest;
		readonly read: (name: BackupItemName) => Bytes;
	},
) {
	const manifest = parseBackupManifest(value);
	requireRevision(manifest);
	const salt = randomBytes(32).toString("hex");
	const header = framed(
		parseBackupArchiveHeader({ format, keyRef, keyId: keyId(key), salt }),
	);
	const secret = archiveKey(key, header, salt);
	async function* plaintext() {
		yield framed(manifest);
		yield* itemBytes(manifest, read);
	}
	const hash = createHash("sha256");
	let bytes = 0;
	const file = await open(path, "wx", 0o600);
	const write = async (part: Uint8Array) => {
		hash.update(part);
		bytes += part.length;
		await file.writeFile(part);
	};
	try {
		await write(header);
		let index = 0;
		for await (const chunk of inChunks(plaintext(), chunkBytes)) {
			const cipher = createCipheriv(
				"aes-256-gcm",
				secret,
				chunkNonce(index++, chunk.last),
			);
			await write(cipher.update(chunk.bytes));
			await write(Buffer.concat([cipher.final(), cipher.getAuthTag()]));
		}
		await file.sync();
	} catch (error) {
		await rm(path, { force: true });
		throw error;
	} finally {
		secret.fill(0);
		await file.close();
	}
	const digest: Digest = `sha256:${hash.digest("hex")}`;
	return { digest, bytes };
}

async function* opened(sealed: Bytes, secret: Uint8Array) {
	let index = 0;
	for await (const { bytes, last } of inChunks(sealed, chunkBytes + tagBytes)) {
		if (bytes.length < tagBytes) throw damaged();
		const decipher = createDecipheriv(
			"aes-256-gcm",
			secret,
			chunkNonce(index++, last),
		);
		decipher.setAuthTag(bytes.subarray(-tagBytes));
		try {
			yield Buffer.concat([
				decipher.update(bytes.subarray(0, -tagBytes)),
				decipher.final(),
			]);
		} catch (cause) {
			throw damaged(cause);
		}
	}
}

async function readManifest(content: ReturnType<typeof reader>) {
	const { value } = await content.frame(manifestLimit);
	try {
		return parseBackupManifest(value);
	} catch (cause) {
		throw new Error(
			"This backup does not list all eight items of a complete Nod installation.",
			{ cause },
		);
	}
}

export async function openBackup(
	source: Bytes,
	{
		key,
		into,
		accept,
		each,
	}: {
		readonly key: KeyObject;
		readonly into?: string;
		readonly each?: ReceiveItem | undefined;
		readonly accept?: (manifest: BackupManifest) => Promise<void>;
	},
) {
	const hash = createHash("sha256");
	let bytes = 0;
	async function* measured() {
		for await (const part of source) {
			hash.update(part);
			bytes += part.length;
			yield part;
		}
	}
	const input = reader(measured());
	let secret: ReturnType<typeof archiveKey> | undefined;
	let extracting = false;
	try {
		const { raw, header } = await readHeader(input);
		if (header.keyId !== keyId(key))
			throw new Error(
				`This backup was made with another key. Recover ${header.keyRef} from your owner store’s history.`,
			);
		secret = archiveKey(key, raw, header.salt);
		if (into) await mkdir(into, { mode: 0o700 });
		extracting = true;
		const content = reader(opened(input.remaining(), secret));
		const manifest = await readManifest(content);
		requireRevision(manifest);
		await accept?.(manifest);
		if (manifest.items[".env"].bytes > settingsLimit) throw damaged();
		const settings: Uint8Array[] = [];
		for (const name of backupItems) {
			const item = manifest.items[name];
			const itemHash = createHash("sha256");
			const file =
				into && name !== ".env"
					? await open(join(into, name), "wx", 0o600)
					: undefined;
			async function* received() {
				for await (const part of content.take(item.bytes)) {
					itemHash.update(part);
					if (name === ".env") settings.push(part);
					await file?.writeFile(part);
					yield part;
				}
			}
			try {
				if (each) await each(name, item.bytes, received());
				else for await (const _part of received());
				await file?.sync();
			} finally {
				await file?.close();
			}
			if (`sha256:${itemHash.digest("hex")}` !== item.sha256) throw damaged();
		}
		for await (const extra of content.remaining())
			if (extra.length) throw damaged();
		const digest: Digest = `sha256:${hash.digest("hex")}`;
		return {
			manifest,
			digest,
			bytes,
			settings: Buffer.concat(settings).toString("utf8"),
		};
	} catch (error) {
		if (into && extracting) await rm(into, { recursive: true, force: true });
		throw error;
	} finally {
		secret?.fill(0);
		await input.close();
	}
}
