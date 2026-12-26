import type { KeyObject } from "node:crypto";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseJsonValue } from "@hobo/core/json";
import { withSqliteLease } from "@hobo/data-sqlite";
import { scheduledBackups } from "@hobo/trails/recovery";

import { parseBackupRecord } from "./_generated/cue/nod_backup/parse.js";
import type { BackupRecord } from "./_generated/cue/nod_backup/types.js";
import { privateDirectory } from "./assets.mts";
import { type Digest, openBackup, sealBackup } from "./backup-archive.mts";
import type { captureInstallation } from "./backup-capture.mts";
import { BackupFailure, stoppable } from "./backup-failure.mts";

const recordName = "backup.json";
const partialSuffix = ".partial";
const day = 86_400_000;

export const backupKeyName = "NOD_BACKUP_KEY";

export type BackupVault = Awaited<ReturnType<typeof openBackupVault>>;

export function backupLayout(home: string, id: string) {
	const root = join(home, "backups", "nod", id);
	return {
		root,
		points: join(root, "points"),
		checks: join(root, "checks"),
		archives: join(root, "archives"),
		journal: join(root, "journal"),
		work: join(root, "work"),
	};
}

export async function onlyBackupCommand<T>(
	{ root }: ReturnType<typeof backupLayout>,
	run: () => Promise<T>,
) {
	let entered = false;
	try {
		return await withSqliteLease(join(root, "run.lease.sqlite"), () => {
			entered = true;
			return run();
		});
	} catch (error) {
		if (entered) throw error;
		throw new BackupFailure(
			"busy",
			"Another backup command is running for this installation. Let it finish, then retry.",
			{ cause: error },
		);
	}
}

interface Recorded {
	readonly name: string;
	readonly point: number;
}

const digestOf = (record: BackupRecord): Digest =>
	`sha256:${record.archive.slice("sha256:".length)}`;

export async function openBackupVault({
	createKey,
	id,
	intervalMs,
	keyRef,
	layout,
	loadKey,
	now,
	otherCopies,
	retain,
	signal,
}: {
	readonly id: string;
	readonly intervalMs: number | undefined;
	readonly keyRef: string;
	readonly layout: ReturnType<typeof backupLayout>;
	readonly loadKey: (options: {
		readonly create: boolean;
	}) => Promise<KeyObject | undefined>;
	readonly now: () => number;
	readonly retain: number;
	readonly signal: AbortSignal;
	readonly createKey: boolean;
	readonly otherCopies: () => Promise<readonly string[]>;
}) {
	for (const path of Object.values(layout)) await privateDirectory(path);
	const recordedPath = join(layout.root, "recorded");
	const prefix = `nod-${id.slice(0, 16)}-`;
	const nameOf = (record: BackupRecord) =>
		`${prefix}${String(record.capturedAtMs).padStart(16, "0")}-${record.archive.slice("sha256:".length)}.nod`;
	const pathOf = (record: BackupRecord) =>
		join(layout.archives, nameOf(record));

	let held: KeyObject | undefined;
	const schedule = scheduledBackups(
		{
			app: `nod-${id}`,
			keyRef,
			vault: layout.points,
			scratch: layout.checks,
			intervalMs: intervalMs ?? 1,
			startsAt: 0,
			retain,
			rpoMs: intervalMs ?? day,
			rtoMs: day,
		},
		{
			now,
			lease: withSqliteLease,
			resolve: async () => held,
			async verify(target) {
				const record = parseBackupRecord(
					parseJsonValue(await readFile(join(target, recordName), "utf8")),
				);
				await verify(record);
				return true;
			},
		},
	);
	const exclusive = <T,>(run: () => Promise<T>) =>
		onlyBackupCommand(layout, run);
	const isEmpty = async () =>
		!schedule.inventory().length && !(await readdir(layout.archives)).length;
	held = await loadKey({ create: false });
	if (
		!held &&
		createKey &&
		(await isEmpty()) &&
		!(await otherCopies()).some((name) => name.startsWith(prefix))
	)
		held = await exclusive(() => loadKey({ create: true }));
	if (!held)
		throw new BackupFailure(
			"key",
			`Your owner store has no ${keyRef.slice("owner://".length)}. If you have backups, recover that entry from the store’s history, because they need it. If you have none, make the first one with backup run.`,
		);
	const key = held;

	const openArchive = (name: string) =>
		openBackup(
			stoppable(createReadStream(join(layout.archives, name)), signal),
			{ key },
		);
	async function verify(record: BackupRecord) {
		const opened = await openArchive(nameOf(record));
		if (opened.digest !== record.archive)
			throw new Error("The archive is not the one that was recorded.");
		return opened.manifest;
	}
	async function readRecord(point: number) {
		const [object] = await schedule.open(point);
		return parseBackupRecord(
			parseJsonValue(Buffer.from(object?.bytes ?? []).toString("utf8")),
		);
	}
	async function readRecords() {
		const readable: BackupRecord[] = [];
		const recorded: Recorded[] = [];
		const damaged: number[] = [];
		for (const { point } of schedule.inventory())
			await readRecord(point).then(
				(record) => {
					readable.push(record);
					recorded.push({ name: nameOf(record), point });
				},
				() => damaged.push(point),
			);
		return { readable, recorded, damaged };
	}
	async function unrecorded() {
		const recorded = new Set((await readRecords()).readable.map(nameOf));
		return (await readdir(layout.archives)).filter(
			(name) => !recorded.has(name) && !name.endsWith(partialSuffix),
		);
	}
	async function removeRetired(earlier: readonly Recorded[]) {
		const [newest] = (await readRecords()).recorded;
		const points = new Set(schedule.inventory().map(({ point }) => point));
		const present = new Set(await readdir(layout.archives));
		for (const { name, point } of earlier)
			if (
				newest &&
				newest.point > point &&
				!points.has(point) &&
				present.has(name)
			)
				await rm(join(layout.archives, name), { force: true });
		await rm(recordedPath, { force: true });
	}
	async function finishRetirement() {
		const lines = await readFile(recordedPath, "utf8").catch(() => "");
		await removeRetired(
			lines.split("\n").map((line) => {
				const [point, name = ""] = line.split(" ");
				return { name, point: Number(point) };
			}),
		);
	}
	function requireClock() {
		const [newest] = schedule.inventory();
		if (newest && newest.point > now())
			throw new BackupFailure(
				"clock",
				`The newest backup is dated ${new Date(newest.point).toISOString()}, which is later than this computer’s clock. Nod was not paused. Correct the clock. If the clock is right, move the file that ends in -${newest.point}.hbk out of ${layout.points}, then back up again. The backup itself stays.`,
			);
	}
	return {
		key,
		prefix,
		unrecorded,
		openArchive,
		records: async () => (await readRecords()).readable,
		damagedRecords: async () => (await readRecords()).damaged,
		verify,
		nameOf,
		pathOf,
		digestOf,
		nextDueAtMs() {
			const [newest] = schedule.inventory();
			return intervalMs && newest ? newest.point + intervalMs : null;
		},
		exclusive,
		async store(capture: () => ReturnType<typeof captureInstallation>) {
			let record: BackupRecord | undefined;
			for (const name of await readdir(layout.archives))
				if (name.endsWith(partialSuffix)) await rm(join(layout.archives, name));
			requireClock();
			await finishRetirement();
			const { recorded: before } = await readRecords();
			const points = new Set(schedule.inventory().map(({ point }) => point));
			const result = await schedule
				.tick(async () => {
					const { manifest, read, capturedAtMs, downtimeMs } = await capture();
					const partial = join(
						layout.archives,
						`${randomUUID()}${partialSuffix}`,
					);
					const { digest, bytes } = await sealBackup(partial, {
						key,
						keyRef,
						manifest,
						read,
					});
					record = { archive: digest, bytes, capturedAtMs, downtimeMs };
					await rename(partial, pathOf(record));
					await writeFile(
						recordedPath,
						before.map(({ name, point }) => `${point} ${name}\n`).join(""),
						{ mode: 0o600, flush: true },
					);
					return [
						{ path: recordName, bytes: Buffer.from(JSON.stringify(record)) },
					];
				})
				.catch(async (error) => {
					const published = schedule
						.inventory()
						.some(({ point }) => !points.has(point));
					if (record && !published) {
						await rm(pathOf(record), { force: true });
						await rm(recordedPath, { force: true });
					}
					throw error;
				});
			if (!record) {
				if (!("due" in result) || result.due === undefined)
					throw new Error("The backup schedule returned no due time.");
				return { due: result.due };
			}
			const { readable: kept } = await readRecords();
			await removeRetired(before);
			return { record, kept: kept.length };
		},
	};
}
