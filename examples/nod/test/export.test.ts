import { createHash, createSecretKey, randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { appendFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { Decrypter } from "age-encryption";
import { extract } from "tar-stream";
import { afterEach, beforeEach, expect, it } from "vitest";

import { backupItems } from "../src/backup-archive.mts";
import {
	describeExports,
	type ExportOptions,
	exportDestination,
	openNodExports,
} from "../src/export.mts";
import { exportOf } from "../src/export-journal.mts";
import { nodRelease } from "../src/release.ts";
import {
	conversation,
	id,
	openWorld,
	projectDir,
	secrets,
	written,
} from "./backup-world.ts";

const hour = 3_600_000;
const { signal } = new AbortController();
const sha256 = (bytes: string | Buffer) =>
	createHash("sha256").update(bytes).digest("hex");

let world: ReturnType<typeof openWorld>;
let target: string;
beforeEach(async () => {
	world = openWorld();
	target = join(world.root, "carried");
	mkdirSync(target);
	const backups = await world.open();
	await backups.run();
	await backups.close();
	world.state.said.length = 0;
});
afterEach(() => rm(world.root, { recursive: true, force: true }));

async function withExports<T>(
	run: (exports: Awaited<ReturnType<typeof openNodExports>>) => Promise<T>,
	keys = world.keys,
	changed: Partial<ExportOptions> = {},
) {
	const mine = new Map(world.keys);
	if (keys !== world.keys) {
		world.keys.clear();
		for (const [name, key] of keys) world.keys.set(name, key);
	}
	const texts = { LICENSE: "invented license\n", NOTICE: "invented notice\n" };
	const notices = join(world.root, "notices");
	mkdirSync(notices, { recursive: true });
	const asset = (name: keyof typeof texts) => {
		writeFileSync(join(notices, name), texts[name], { mode: 0o644 });
		return {
			name,
			bytes: texts[name].length,
			sha256: sha256(texts[name]),
			url: `https://example.com/${name}`,
		};
	};
	const exports = await openNodExports({
		projectDir,
		home: world.home,
		signal,
		now: () => world.state.at,
		openMaintenance: world.maintenance,
		notices,
		noticeAssets: () => ({
			LICENSE: asset("LICENSE"),
			NOTICE: asset("NOTICE"),
		}),
		say: (line) => world.state.said.push(line),
		...changed,
	});
	try {
		return await run(exports);
	} finally {
		await exports.close();
		if (keys !== world.keys) {
			world.keys.clear();
			for (const [name, key] of mine) world.keys.set(name, key);
		}
	}
}

const approval = () => {
	const [name = ""] = readdirSync(
		join(world.home, "backups", "nod", id, "archives"),
	);
	return name.slice(-68, -4);
};
async function make(validHours = 24) {
	const made = await withExports((exports) =>
		exports.create({ approve: approval(), validHours }),
	);
	if (!made) throw new Error("Nothing was exported.");
	return made;
}
const retrieve = (exportId: string, keys = world.keys) =>
	withExports(
		async (exports) =>
			exports.retrieve(
				exportId,
				await exportDestination(target, true, world.home, exportId, signal),
			),
		keys,
	);
const report = () => withExports((exports) => exports.report());
const sealed = (exportId: string) =>
	join(world.home, "exports", "nod", id, "sealed", exportId);
const carried = (exportId: string) => join(target, `nod-export-${exportId}`);

async function unpack(folder: string, entry: string) {
	const key = world.keys.get(entry.slice(entry.indexOf("NOD_EXPORT_")));
	const decrypter = new Decrypter();
	decrypter.addPassphrase(key?.export().toString("base64") ?? "");
	const plain = await decrypter.decrypt(
		readFileSync(join(folder, "nod-backup.tar.age")),
	);
	const items: [string, string][] = [];
	const reader = extract();
	reader.end(Buffer.from(plain));
	for await (const item of reader)
		items.push([item.header.name, await text(item)]);
	return items;
}

it("makes an export that Nod’s own restore can use, without touching Nod", async () => {
	const { pauses } = world.state;
	const running = [...world.state.running];
	const made = await make();
	await retrieve(made.exportId);
	const folder = carried(made.exportId);

	const items = await unpack(folder, made.recoveryEntry);
	expect(items.map(([name]) => name)).toEqual([
		"nod-backup/",
		...backupItems.map((name) => `nod-backup/${name}`),
	]);
	const contents = new Map(items);
	expect(contents.get("nod-backup/source-commit")).toBe(
		`${nodRelease.revision}\n`,
	);
	expect(contents.get("nod-backup/postgres.dump")).toContain(conversation);
	const settings = contents.get("nod-backup/.env") ?? "";
	expect(settings).toContain(`NOD_VAULT_KEY=${secrets.NOD_VAULT_KEY}\n`);
	expect(settings).toMatch(/^NOD_AUTH_TOKEN=[0-9a-f]{64}$/mu);
	expect(settings).toContain("\nNOD_FEEDBACK_ENABLED=false\n");
	for (const kept of ["NOD_AUTH_TOKEN", "NOD_POSTGRES_PASSWORD"] as const)
		expect(settings).not.toContain(secrets[kept]);

	const listed = readFileSync(join(folder, "SHA256SUMS"), "utf8")
		.trimEnd()
		.split("\n")
		.map((line) => line.split("  "));
	expect(listed.map(([, name]) => name).sort()).toEqual(
		readdirSync(folder)
			.filter((name) => name !== "SHA256SUMS")
			.sort(),
	);
	for (const [sum, name = ""] of listed)
		expect(sha256(readFileSync(join(folder, name)))).toBe(sum);
	expect(world.state.pauses).toBe(pauses);
	expect([...world.state.running]).toEqual(running);
});

it("puts no contents, credentials or recovery key in files or messages", async () => {
	const made = await make();
	await retrieve(made.exportId);
	const recorded = describeExports(await report(), world.state.at);
	const key = world.keys
		.get(`NOD_EXPORT_${made.exportId.toUpperCase()}`)
		?.export()
		.toString("base64");
	expect(key).toHaveLength(44);
	const found = [
		...[...written(world.home), ...written(target)].map((path) =>
			readFileSync(path, "latin1"),
		),
		...world.state.said,
		recorded,
	].join("\n");
	for (const secret of [conversation, ...Object.values(secrets), String(key)])
		expect(found).not.toContain(secret);
});

it("exports only the backup that the owner approved", async () => {
	for (const approve of [undefined, "0".repeat(64)])
		expect(
			await withExports((exports) =>
				exports.create({ approve, validHours: 24 }),
			),
		).toBeUndefined();
	expect(world.state.said.join("\n")).toContain(`--approve ${approval()}`);
	expect((await report()).length).toBe(0);
});

it("refuses another owner, whose store has no key or a different one", async () => {
	const { exportId } = await make();
	const name = `NOD_EXPORT_${exportId.toUpperCase()}`;
	const others = [
		new Map(),
		new Map(
			["NOD_BACKUP_KEY", name].map((each) => [
				each,
				createSecretKey(randomBytes(32)),
			]),
		),
	];
	for (const other of others)
		await expect(retrieve(exportId, other)).rejects.toMatchObject({
			reason: "key",
		});
	for (const other of others)
		await expect(
			withExports((exports) => exports.revoke(exportId), other),
		).rejects.toMatchObject({ reason: "key" });
	expect(existsSync(carried(exportId))).toBe(false);
	expect(exportOf(await report(), exportId)?.refused).toHaveLength(2);
	await retrieve(exportId);
});

it("withdraws an expired export, and its key if nobody retrieved it", async () => {
	const unused = await make(1);
	const used = await make(1);
	await retrieve(used.exportId);
	const keyOf = ({ exportId }: typeof used) =>
		world.keys.get(`NOD_EXPORT_${exportId.toUpperCase()}`);
	const before = [unused, used].map(keyOf);
	world.state.at += hour;
	for (const { exportId } of [unused, used]) {
		await expect(retrieve(exportId)).rejects.toMatchObject({
			reason: "expired",
		});
		expect(existsSync(sealed(exportId))).toBe(false);
	}
	expect(keyOf(unused)).not.toBe(before[0]);
	expect(keyOf(used)).toBe(before[1]);
	await withExports((exports) => exports.revoke(used.exportId));
	expect(keyOf(used)).not.toBe(before[1]);
});

it("makes every copy unreadable after the owner revokes the export", async () => {
	const { exportId, recoveryEntry } = await make();
	await retrieve(exportId);
	await withExports((exports) => exports.revoke(exportId));
	await expect(unpack(carried(exportId), recoveryEntry)).rejects.toThrow();
	await expect(retrieve(exportId)).rejects.toMatchObject({ reason: "revoked" });
	expect(existsSync(sealed(exportId))).toBe(false);
	const record = exportOf(await report(), exportId);
	expect(record).toMatchObject({
		retrieved: [{ place: "directory", retrievedAtMs: world.state.at }],
		refused: [{ reason: "revoked" }],
		revoked: { revokedAtMs: world.state.at },
	});
});

it.each([
	["nod-backup.tar.age", (path: string) => appendFile(path, "x")],
	["RESTORE.md", (path: string) => appendFile(path, "x")],
	["NOTICE", (path: string) => rm(path)],
	["SHA256SUMS", (path: string) => appendFile(path, "x")],
])("refuses an export with a damaged %s", async (name, damage) => {
	const { exportId } = await make();
	await damage(join(sealed(exportId), name));
	await expect(retrieve(exportId)).rejects.toMatchObject({ reason: "damaged" });
	expect(existsSync(carried(exportId))).toBe(false);
	expect(exportOf(await report(), exportId)?.refused).toMatchObject([
		{ reason: "damaged" },
	]);
});

it("replaces an expired key later if another owner ran the first command", async () => {
	const { exportId } = await make(1);
	const name = `NOD_EXPORT_${exportId.toUpperCase()}`;
	const before = world.keys.get(name);
	world.state.at += hour;
	await expect(retrieve(exportId, new Map())).rejects.toMatchObject({
		reason: "expired",
	});
	expect(world.keys.get(name)).toBe(before);
	await expect(retrieve(exportId)).rejects.toMatchObject({ reason: "expired" });
	expect(world.keys.get(name)).not.toBe(before);
});

it("revokes an export whose recovery key the owner already deleted", async () => {
	const { exportId } = await make();
	world.keys.delete(`NOD_EXPORT_${exportId.toUpperCase()}`);
	await withExports((exports) => exports.revoke(exportId));
	expect(existsSync(sealed(exportId))).toBe(false);
	expect(exportOf(await report(), exportId)?.revoked).toBeDefined();
});

it("leaves no file behind and names the unused key when it cannot finish", async () => {
	const stopped = new AbortController();
	const work = join(world.home, "exports", "nod", id, "work");
	await expect(
		withExports(
			(exports) => exports.create({ approve: approval(), validHours: 24 }),
			world.keys,
			{
				signal: stopped.signal,
				openMaintenance: async () => {
					const maintenance = await world.maintenance();
					return {
						...maintenance,
						async key(name, options) {
							const key = await maintenance.key(name, options);
							if (name.startsWith("NOD_EXPORT_")) stopped.abort();
							return key;
						},
					};
				},
			},
		),
	).rejects.toThrow();
	expect(readdirSync(work)).toEqual([]);
	expect(world.state.said.join("\n")).toContain(
		"You can delete the unused owner store entry",
	);
	expect(await report()).toEqual([]);
});

it("leaves no checksum list when a copy is cut off, and can repeat it", async () => {
	const { exportId } = await make();
	const place = await exportDestination(
		target,
		true,
		world.home,
		exportId,
		signal,
	);
	await expect(
		withExports((exports) =>
			exports.retrieve(exportId, {
				...place,
				write: async (name, source, stopped) => {
					await place.write(name, source, stopped);
					if (name.startsWith("LICENSE")) throw new Error("Connection lost.");
				},
			}),
		),
	).rejects.toMatchObject({ reason: "destination" });
	expect(existsSync(join(carried(exportId), "SHA256SUMS"))).toBe(false);
	await retrieve(exportId);
	expect(
		readdirSync(carried(exportId)).filter((name) => name.endsWith(".partial")),
	).toEqual([]);
});

it.each(["https://example.com/share", "s3://bucket/nod", "relative", ""])(
	"never sends an export to %j",
	async (address) => {
		await expect(
			exportDestination(address, true, world.home, "0".repeat(16), signal),
		).rejects.toThrow("never puts an export at a web address");
	},
);

it("asks before it sends an export to another computer", async () => {
	const send = (external: boolean) =>
		exportDestination(
			"ssh://owner@new-computer/home/owner",
			external,
			world.home,
			"0".repeat(16),
			signal,
		);
	await expect(send(false)).rejects.toThrow("--external-store");
	expect((await send(true)).place).toBe("ssh");
});
