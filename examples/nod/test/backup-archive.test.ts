import { createHash, createSecretKey, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import {
	type BackupItemName,
	type BackupManifest,
	backupItems,
	completeMarker,
	openBackup,
	readBackupKeyReference,
	sealBackup,
	vaultKeyFingerprint,
} from "../src/backup-archive.mts";

const revision = "a".repeat(40);
const image = `sha256:${"b".repeat(64)}`;
const keyRef = "owner://HOBO_0123456789ABCDEF_NOD_BACKUP_KEY";
const key = createSecretKey(randomBytes(32));
const chunkBytes = 1024 * 1024;
const items = {
	".env": Buffer.from("NOD_VAULT_KEY=synthetic-vault-key\n"),
	"postgres.dump": randomBytes(2 * chunkBytes + 7),
	"server-data.tar.gz": Buffer.from("synthetic server files"),
	"workspace-data.tar.gz": randomBytes(chunkBytes),
	"workspace-tools.tar.gz": Buffer.from("synthetic tools"),
	"browser-data.tar.gz": Buffer.from("synthetic browser profile"),
	"source-commit": Buffer.from(`${revision}\n`),
	complete: Buffer.from(completeMarker),
} satisfies Record<BackupItemName, Buffer>;
const digest = (bytes: Uint8Array) =>
	`sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const manifest: BackupManifest = {
	capturedAtMs: 1_767_000_000_000,
	revision,
	architecture: "amd64",
	images: {
		browser: image,
		inference: image,
		ingress: image,
		"model-api": image,
		postgres: image,
		runtime: image,
		server: image,
		workspace: image,
	},
	project: `hobo-${"c".repeat(20)}`,
	composeSha256: image,
	vaultKeyFingerprint: vaultKeyFingerprint("synthetic-vault-key"),
	runningServices: ["server", "postgres"],
	items: Object.fromEntries(
		Object.entries(items).map(([name, bytes]) => [
			name,
			{ bytes: bytes.length, sha256: digest(bytes) },
		]),
	) as BackupManifest["items"],
};

async function* stream(bytes: Uint8Array) {
	for (let at = 0; at < bytes.length; at += 65_536)
		yield bytes.subarray(at, at + 65_536);
}
const read = (name: BackupItemName) => stream(items[name]);

let root: string;
let archive: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "nod-backup-archive-"));
	archive = join(root, "backup.nod");
});
afterEach(() => rm(root, { recursive: true, force: true }));

const seal = (overrides = {}) =>
	sealBackup(archive, { key, keyRef, manifest, read, ...overrides });

it("returns every item of a sealed installation and keeps its contents unreadable", async () => {
	const sealed = await seal();
	const bytes = readFileSync(archive);
	expect(sealed).toEqual({ digest: digest(bytes), bytes: bytes.length });
	expect((await stat(archive)).mode & 0o777).toBe(0o600);
	for (const name of [".env", "server-data.tar.gz", "complete"] as const)
		expect(bytes.includes(items[name])).toBe(false);
	expect(await readBackupKeyReference(stream(bytes))).toMatchObject({ keyRef });

	const into = join(root, "restored");
	expect(await openBackup(stream(bytes), { key, into })).toEqual({
		...sealed,
		manifest,
		settings: items[".env"].toString(),
	});
	const stored = backupItems.filter((name) => name !== ".env");
	expect(readdirSync(into).sort()).toEqual([...stored].sort());
	for (const name of stored) {
		expect(readFileSync(join(into, name)).equals(items[name])).toBe(true);
		expect((await stat(join(into, name))).mode & 0o777).toBe(0o600);
	}
});

it("blocks a restore from an altered, shortened, extended or reordered archive", async () => {
	await seal();
	const bytes = readFileSync(archive);
	const start = 4 + bytes.readUInt32BE();
	const sealedChunk = chunkBytes + 16;
	const flipped = (at: number) => {
		const copy = Buffer.from(bytes);
		copy.writeUInt8(copy.readUInt8(at) ^ 1, at);
		return copy;
	};
	const damaged = {
		"altered salt": flipped(start - 10),
		"altered first part": flipped(start + 100),
		"altered later part": flipped(start + sealedChunk + 5),
		"altered end": flipped(bytes.length - 1),
		"cut at a chunk": bytes.subarray(0, start + sealedChunk),
		"cut in a chunk": bytes.subarray(0, bytes.length - 40),
		"no contents": bytes.subarray(0, start),
		extended: Buffer.concat([bytes, Buffer.from("more")]),
		reordered: Buffer.concat([
			bytes.subarray(0, start),
			bytes.subarray(start + sealedChunk, start + 2 * sealedChunk),
			bytes.subarray(start, start + sealedChunk),
			bytes.subarray(start + 2 * sealedChunk),
		]),
	};
	const into = join(root, "restored");
	for (const [change, copy] of Object.entries(damaged)) {
		await expect(
			openBackup(stream(copy), { key, into }),
			change,
		).rejects.toThrow(/damaged or incomplete|not a Nod backup/);
		expect(existsSync(into), change).toBe(false);
	}
});

it("refuses to seal an installation without its marker, an item or its own revision", async () => {
	const without = (name: BackupItemName) => ({
		manifest: {
			...manifest,
			items: { ...manifest.items, [name]: undefined },
		},
	});
	for (const name of backupItems)
		await expect(seal(without(name))).rejects.toThrow();
	await expect(
		seal({ manifest: { ...manifest, revision: "d".repeat(40) } }),
	).rejects.toThrow("another Nod revision");
	await expect(
		seal({
			read: (name: BackupItemName) =>
				stream(name === "postgres.dump" ? randomBytes(9) : items[name]),
		}),
	).rejects.toThrow("postgres.dump changed");
	expect(existsSync(archive)).toBe(false);
});

it("names the owner entry when another key made the backup", async () => {
	await seal();
	await expect(
		openBackup(stream(readFileSync(archive)), {
			key: createSecretKey(randomBytes(32)),
		}),
	).rejects.toThrow(keyRef);
});

it("closes a source that it refuses at the first bytes", async () => {
	let closed = false;
	async function* endless() {
		try {
			for (;;) yield Buffer.alloc(65_536, "x");
		} finally {
			closed = true;
		}
	}
	await expect(openBackup(endless(), { key })).rejects.toThrow(
		"not a Nod backup",
	);
	expect(closed).toBe(true);
});
