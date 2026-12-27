import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
	openLocalContainerMaintenance,
	requireLocalDeploymentOwner,
} from "@hobo/cli/local-container-maintenance";

import { ensureAsset } from "./assets.mts";
import { openBackup, type ReceiveItem } from "./backup-archive.mts";
import { captureInstallation, clearWork } from "./backup-capture.mts";
import {
	type BackupDestination,
	backupDestination,
	CopyFailure,
	copyBackup,
} from "./backup-destination.mts";
import {
	asBackupFailure,
	BackupFailure,
	stoppable,
} from "./backup-failure.mts";
import { type BackupHost, backupHost } from "./backup-host.mts";
import {
	readInstallation,
	readServices,
	refuseOverrides,
	restoreServices,
} from "./backup-installation.mts";
import {
	type BackupReport,
	openBackupJournal,
	readBackupReport,
} from "./backup-journal.mts";
import {
	backupKeyName,
	backupLayout,
	openBackupVault,
} from "./backup-vault.mts";
import { askNod } from "./ingress.mts";
import { pinnedRevisionOf } from "./project-folder.mts";
import { approvedOrigin } from "./public-address.mts";
import {
	type Asset,
	backupHelperImage,
	backupScriptOf,
	nodRelease,
	type Release,
} from "./release.ts";
import { restoreNod, stopPrecisionMs } from "./restore.mts";

const hour = 3_600_000;
const minute = 60_000;
const retryMs = 15 * minute;
const defaultRetain = 7;

export interface BackupOptions {
	readonly projectDir: string;
	readonly home: string;
	readonly retain?: number | undefined;
	readonly waitMs: number;
	readonly intervalMs?: number | undefined;
	readonly destination?: BackupDestination | undefined;
	readonly release?: Release;
	readonly script?: string | undefined;
	readonly scriptAsset?: Asset;
	readonly signal: AbortSignal;
	readonly now?: () => number;
	readonly host?: BackupHost;
	readonly reachable?: () => Promise<boolean>;
	readonly openMaintenance?: typeof openLocalContainerMaintenance;
	readonly free?: (path: string) => Promise<number>;
	readonly createKey?: boolean;
	readonly say?: (line: string) => void;
}

const nodAnswers = async (home: string, projectDir: string) =>
	askNod("/", {
		origin: await approvedOrigin(home, projectDir),
		waitMs: 1000,
	}).then(
		({ status }) => status >= 200 && status < 300,
		() => false,
	);

export type NodBackups = Awaited<ReturnType<typeof openNodBackups>>;

export async function openNodBackups(options: BackupOptions) {
	const {
		destination,
		intervalMs,
		now = Date.now,
		openMaintenance = openLocalContainerMaintenance,
		projectDir,
		release = nodRelease,
		say = console.log,
		signal,
		waitMs,
	} = options;
	const home = await realpath(options.home);
	const host = options.host ?? backupHost(home);
	const reachable = options.reachable ?? (() => nodAnswers(home, projectDir));
	const maintenance = await openMaintenance({ projectDir, hoboHome: home });
	const { exclusive, id, projectName } = maintenance;
	const layout = backupLayout(home, id);
	async function open() {
		const { lastBackup } = await readBackupReport(layout.journal);
		const retain = options.retain ?? lastBackup?.retain ?? defaultRetain;
		const vault = await openBackupVault({
			id,
			intervalMs,
			createKey: options.createKey ?? true,
			async otherCopies() {
				if (!destination) return [];
				await destination.prepare();
				return destination.list();
			},
			keyRef: maintenance.keyReference(backupKeyName),
			layout,
			loadKey: ({ create }) => maintenance.key(backupKeyName, { create }),
			now,
			retain,
			signal,
		});
		return {
			vault,
			retain,
			journal: openBackupJournal(layout.journal, now),
		};
	}
	const { vault, journal, retain } = await open().catch(async (error) => {
		await maintenance.close().catch(() => undefined);
		throw error;
	});

	async function resume() {
		const { interrupted } = await journal.report();
		if (!interrupted) return;
		await exclusive(async () => {
			const found = await readServices(host, projectName);
			if (found.length) {
				say("An earlier backup was cut off. Starting Nod’s services again.");
				const before = interrupted.runningServices;
				await restoreServices(host, projectName, before, {
					stopExtra: false,
				}).catch(() =>
					restoreServices(host, projectName, before, {
						stopExtra: false,
						healthy: [],
						timeoutMs: 0,
					}),
				);
			}
			await journal.record({
				type: "nod.BackupServicesRestored",
				data: { restoredAtMs: now() },
			});
		});
	}

	let pausedNod = false;
	async function capture() {
		if ((await pinnedRevisionOf(projectDir)) !== release.revision)
			throw new Error(
				"This folder now holds another Nod version. Start this command again.",
			);
		const captured = await captureInstallation({
			host,
			approved: () => readInstallation(maintenance),
			composePath: join(projectDir, "local.compose.json"),
			revision: release.revision,
			script: await ensureAsset(
				options.scriptAsset ?? backupScriptOf(release.revision),
				layout.root,
				false,
				options.script,
			),
			helperImage: backupHelperImage,
			work: layout.work,
			journal,
			exclusive,
			reachable,
			onPause: () => {
				pausedNod = true;
			},
			waitMs,
			now,
			signal,
			free: options.free,
		});
		say("Nod is running again. Encrypting and checking the backup.");
		return captured;
	}

	async function copyLatest() {
		if (!destination) return true;
		const [record] = await vault.records();
		if (!record) throw new Error("There is no backup to copy yet.");
		const { archive } = record;
		try {
			await copyBackup(destination, {
				digest: vault.digestOf(record),
				key: vault.key,
				name: vault.nameOf(record),
				path: vault.pathOf(record),
				prefix: vault.prefix,
				retain,
				signal,
			});
		} catch (error) {
			const failure = CopyFailure.from(
				error instanceof Error ? error : undefined,
				signal.aborted,
			);
			await journal.record({
				type: "nod.BackupCopyFailed",
				data: { archive, failedAtMs: now(), reason: failure.reason },
			});
			say(
				`The backup is on this computer, but the other copy failed. ${failure.message} Then run the copy command again.`,
			);
			return false;
		}
		await journal.record({
			type: "nod.BackupCopied",
			data: { archive, copiedAtMs: now(), place: destination.place },
		});
		say("The other copy was read back and checked.");
		return true;
	}

	async function copyDue() {
		if (!destination) return true;
		const [record] = await vault.records();
		if (!record) return true;
		const present = await destination.list().catch((): string[] => []);
		return present.includes(vault.nameOf(record)) || copyLatest();
	}

	async function backUp() {
		pausedNod = false;
		try {
			await clearWork(host, layout.work);
			await resume();
			const stored = await vault.store(capture);
			if (!stored.record) return stored;
			const { record, kept } = stored;
			await journal.record({
				type: "nod.BackupCompleted",
				data: {
					...record,
					completedAtMs: now(),
					retain,
					kept,
					nextDueAtMs: vault.nextDueAtMs(),
				},
			});
			return { due: undefined };
		} catch (error) {
			const failure = asBackupFailure(
				error instanceof Error ? error : undefined,
				signal.aborted,
			);
			await clearWork(host, layout.work).catch(() => undefined);
			await journal
				.record({
					type: "nod.BackupFailed",
					data: { failedAtMs: now(), reason: failure.reason },
				})
				.catch(() => undefined);
			failure.pausedNod = pausedNod;
			throw failure;
		} finally {
			await clearWork(host, layout.work).catch(() => undefined);
		}
	}

	const isIntact = (reading: Promise<unknown>) =>
		reading.then(
			() => true,
			() => false,
		);

	async function verifyCopies(place: BackupDestination) {
		const names = await place.list().catch(() => undefined);
		if (!names)
			return [{ name: "the other place, which did not answer", intact: false }];
		const [newest] = await vault.records();
		const missing =
			newest && !names.includes(vault.nameOf(newest))
				? [{ name: "other copy of the newest backup", intact: false }]
				: [];
		const checked: { name: string; intact: boolean }[] = [];
		for (const name of names)
			if (name.startsWith(vault.prefix) && name.endsWith(".nod")) {
				const source = stoppable(place.read(name), signal);
				checked.push({
					name: `other copy ${name}`,
					intact: await openBackup(source, { key: vault.key }).then(
						({ digest }) =>
							name.endsWith(`-${digest.slice("sha256:".length)}.nod`),
						() => false,
					),
				});
			}
		return [...missing, ...checked];
	}

	async function verifyAll() {
		const checked = (await vault.damagedRecords()).map((point) => ({
			name: `record of the backup from ${when(point)}`,
			intact: false,
		}));
		for (const record of await vault.records())
			checked.push({
				name: vault.nameOf(record),
				intact: await isIntact(vault.verify(record)),
			});
		for (const name of await vault.unrecorded())
			checked.push({
				name: `${name} (without a record)`,
				intact: await isIntact(vault.openArchive(name)),
			});
		if (destination) checked.push(...(await verifyCopies(destination)));
		signal.throwIfAborted();
		return checked;
	}

	return {
		run: () =>
			vault.exclusive(async () => {
				const { due } = await backUp();
				return {
					due,
					copied: await (due === undefined ? copyLatest() : copyDue()),
				};
			}),
		copy: () => vault.exclusive(copyLatest),
		verify: () => vault.exclusive(verifyAll),
		newest: () =>
			vault.exclusive(async () => {
				const [record] = await vault.records();
				if (!record) return undefined;
				return {
					digest: record.archive,
					manifest: await vault.verify(record),
					path: vault.pathOf(record),
				};
			}),
		copyContents: (path: string, each: ReceiveItem) =>
			openBackup(stoppable(createReadStream(path), signal), {
				key: vault.key,
				each,
			}),
		report: () => journal.report(),
		async close() {
			journal.close();
			await maintenance.close();
		},
	};
}

export async function keepBackingUp(
	backups: Pick<NodBackups, "run">,
	signal: AbortSignal,
	{
		intervalMs = 24 * hour,
		now = Date.now,
		say = console.log,
		wait = async (ms: number) => {
			await sleep(ms, undefined, { signal }).catch(() => undefined);
		},
	}: {
		readonly intervalMs?: number;
		readonly now?: () => number;
		readonly say?: (line: string) => void;
		readonly wait?: (ms: number) => Promise<void>;
	} = {},
) {
	let delay = retryMs;
	while (!signal.aborted) {
		try {
			const { due } = await backups.run();
			delay = retryMs;
			if (due !== undefined) {
				say(`The next backup is due ${when(due)}.`);
				await wait(Math.max(1000, Math.min(due - now(), hour)));
			}
		} catch (error) {
			if (signal.aborted) return;
			const pausedNod = error instanceof BackupFailure && error.pausedNod;
			const retry = pausedNod ? delay : retryMs;
			if (pausedNod) delay = Math.min(delay * 2, Math.max(retryMs, intervalMs));
			say(
				`${error instanceof Error ? error.message : "The backup failed."} HoBo will try again at ${when(now() + retry)}.`,
			);
			await wait(retry);
		}
	}
}

export async function nodBackupJournal(home: string, projectDir: string) {
	await requireLocalDeploymentOwner(projectDir);
	const id = createHash("sha256")
		.update(await realpath(projectDir))
		.digest("hex");
	return backupLayout(await realpath(home), id).journal;
}

const when = (at: number) => new Date(at).toISOString();
const known = <T,>(value: T | undefined, text: (value: T) => string) =>
	value === undefined ? "unknown" : text(value);

const duration = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

function describeRestore({
	capturedAtMs,
	lastChangeAtMs,
	leftovers,
	loadedAtMs,
	messages,
	sealedValues,
	sourceStoppedAtMs,
	startedAtMs,
	verifiedAtMs,
}: NonNullable<BackupReport["lastRestore"]>) {
	const stopped = sourceStoppedAtMs ?? undefined;
	return [
		`  Backup taken:        ${when(capturedAtMs)}`,
		`  Newest change in it: ${known(lastChangeAtMs ?? undefined, (at) => `${when(at)} (${duration(verifiedAtMs - at)} old when checked)`)}`,
		`  Original stopped:    ${known(stopped, when)}`,
		`  Work not covered:    ${known(stopped, (at) => `at most ${duration(Math.max(0, at + stopPrecisionMs - capturedAtMs))} before the original stopped`)}`,
		`  Loading the data:    ${duration(loadedAtMs - startedAtMs)}`,
		`  Whole recovery:      ${duration(verifiedAtMs - startedAtMs)}, from the start of the restore to the check`,
		`  Nod was unavailable: ${known(stopped, (at) => `at most ${duration(verifiedAtMs - at)}`)}`,
		`  Checked:             ${messages} messages loaded, ${sealedValues} protected values opened`,
		`  Left behind:         ${leftovers} temporary containers`,
	];
}

export function describeReport({
	interrupted,
	lastBackup,
	lastCopy,
	lastCopyFailure,
	lastFailure,
	lastRestore,
}: BackupReport) {
	return [
		`Last backup:           ${known(lastBackup, ({ capturedAtMs }) => when(capturedAtMs))}`,
		`Size:                  ${known(lastBackup, ({ bytes }) => `${bytes} bytes`)}`,
		`SHA-256:               ${known(lastBackup, ({ archive }) => archive.slice("sha256:".length))}`,
		`Nod was unavailable:   ${known(lastBackup?.downtimeMs ?? undefined, (ms) => `at most ${(ms / 1000).toFixed(1)} s`)}`,
		`Backups kept:          ${known(lastBackup, ({ kept, retain }) => `${kept} of at most ${retain}`)}`,
		`Next backup due:       ${known(lastBackup, ({ nextDueAtMs }) => (nextDueAtMs === null ? "not scheduled" : when(nextDueAtMs)))}`,
		`Last other copy:       ${known(lastCopy, ({ archive, copiedAtMs }) => `${when(copiedAtMs)}${archive === lastBackup?.archive ? "" : " (an earlier backup)"}`)}`,
		`Last verified restore: ${known(lastRestore, ({ verifiedAtMs }) => when(verifiedAtMs))}`,
		...(lastRestore ? describeRestore(lastRestore) : []),
		`Last failed backup:    ${lastFailure ? `${when(lastFailure.failedAtMs)} (${lastFailure.reason})` : "none recorded"}`,
		`Last failed copy:      ${lastCopyFailure ? `${when(lastCopyFailure.failedAtMs)} (${lastCopyFailure.reason})` : "none recorded"}`,
		...(interrupted
			? [
					"A backup is running, or was cut off. If none is running, start one now: it first starts Nod’s services again.",
				]
			: []),
	].join("\n");
}

function count(name: string, value: string, most: number) {
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > most)
		throw new Error(`Give --${name} as a whole number from 1 to ${most}.`);
	return parsed;
}

const usage =
	"Use: pnpm --silent backup <run|schedule|copy|verify|restore|report> --home <absolute HoBo home>";

function stoppedAt(value: string | undefined) {
	if (value === "unknown") return null;
	const at = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(value ?? "")
		? Date.parse(value ?? "")
		: Number.NaN;
	if (!Number.isSafeInteger(at))
		throw new Error(
			"Stop the original Nod first. Then give --source-stopped with the time in UTC, such as 2026-01-31T09:30:00Z, or unknown if you cannot tell when it stopped.",
		);
	return at;
}

async function main(args: readonly string[]) {
	const { values, positionals } = parseArgs({
		args: args.filter((arg) => arg !== "--"),
		allowPositionals: true,
		options: {
			home: { type: "string" },
			retain: { type: "string" },
			"every-hours": { type: "string", default: "24" },
			"wait-minutes": { type: "string", default: "10" },
			"copy-to": { type: "string" },
			"external-store": { type: "boolean", default: false },
			"backup-script": { type: "string" },
			archive: { type: "string" },
			"source-stopped": { type: "string" },
			"restore-script": { type: "string" },
		},
	});
	const [action, ...rest] = positionals;
	const { home } = values;
	if (!action || rest.length || !home || !isAbsolute(home))
		throw new Error(usage);
	const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
	if (action === "report") {
		console.log(
			describeReport(
				await readBackupReport(await nodBackupJournal(home, projectDir)),
			),
		);
		return true;
	}
	if (!["run", "schedule", "copy", "verify", "restore"].includes(action))
		throw new Error(usage);
	if (action === "copy" && !values["copy-to"])
		throw new Error(
			"Give --copy-to <absolute folder or ssh://owner@host/folder>.",
		);
	if (action === "copy" && values.retain !== undefined)
		throw new Error(
			"Give --retain to backup run or backup schedule. A copy keeps the same number.",
		);
	refuseOverrides(Object.keys(process.env));
	const retain =
		values.retain === undefined
			? undefined
			: count("retain", values.retain, 1000);
	const waitMs = count("wait-minutes", values["wait-minutes"], 1440) * minute;
	const everyMs = count("every-hours", values["every-hours"], 8760) * hour;
	const stop = new AbortController();
	const listen = () => {
		for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
			process.on(signal, () => stop.abort());
	};
	if (action === "restore") {
		if (!values.archive)
			throw new Error(
				"Give --archive <absolute path or ssh://owner@host/folder/file.nod>.",
			);
		const outcome = await restoreNod({
			projectDir,
			home,
			archive: values.archive,
			sourceStoppedAtMs: stoppedAt(values["source-stopped"]),
			script: values["restore-script"],
			signal: stop.signal,
			onSignedIn: listen,
		});
		console.log(
			outcome === "loaded"
				? "Start Nod with hobo up. Then run this command again to check the running copy."
				: describeReport(
						await readBackupReport(await nodBackupJournal(home, projectDir)),
					),
		);
		return true;
	}

	const backups = await openNodBackups({
		projectDir,
		home,
		retain,
		waitMs,
		intervalMs: action === "schedule" ? everyMs : undefined,
		createKey: action === "run" || action === "schedule",
		destination: values["copy-to"]
			? await backupDestination(
					values["copy-to"],
					values["external-store"],
					home,
					{ signal: stop.signal },
				)
			: undefined,
		script: values["backup-script"],
		signal: stop.signal,
	});
	listen();
	try {
		if (action === "schedule") {
			await keepBackingUp(backups, stop.signal, { intervalMs: everyMs });
			return true;
		}
		if (action === "copy") return await backups.copy();
		if (action === "verify") {
			const checked = await backups.verify();
			for (const { name, intact } of checked)
				console.log(`${intact ? "Intact" : "Damaged or unreadable"}: ${name}`);
			if (!checked.length) console.log("There is no backup yet.");
			return checked.length > 0 && checked.every(({ intact }) => intact);
		}
		const { copied } = await backups.run();
		console.log(describeReport(await backups.report()));
		return copied;
	} finally {
		await backups.close().catch((error) => {
			console.error(
				`HoBo could not sign out. ${error instanceof Error ? error.message : ""}`.trim(),
			);
		});
	}
}

if (import.meta.main) {
	try {
		process.exitCode = (await main(process.argv.slice(2))) ? 0 : 1;
	} catch (error) {
		console.error(
			error instanceof Error ? error.message : "The backup failed.",
		);
		process.exitCode = 1;
	}
}
