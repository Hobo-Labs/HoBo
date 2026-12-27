import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import {
	copyFile,
	mkdir,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
	openLocalContainerMaintenance,
	requireLocalDeploymentOwner,
} from "@hobo/cli/local-container-maintenance";
import { withSqliteLease } from "@hobo/data-sqlite";
import { parseExportManifest } from "./_generated/cue/nod_export/parse.js";
import { ensureAsset, privateDirectory } from "./assets.mts";
import { type NodBackups, openNodBackups } from "./backup.mts";
import type { Bytes, Digest } from "./backup-archive.mts";
import {
	type BackupDestination,
	backupDestination,
	directoryDestination,
} from "./backup-destination.mts";
import { stoppable } from "./backup-failure.mts";
import { backupKeyName } from "./backup-vault.mts";
import { archiveName, opensWith, sealExport } from "./export-archive.mts";
import { exportGuide } from "./export-guide.mts";
import {
	type ExportRecord,
	type ExportReport,
	exportOf,
	openExportJournal,
	type RefusalReason,
	readExportReport,
} from "./export-journal.mts";
import { exportLayout } from "./layouts.mts";
import { type Asset, noticesOf, releaseOf } from "./release.ts";
import { storeLocation } from "./store-location.mts";

const hour = 3_600_000;
const sumsName = "SHA256SUMS";
const exportFiles = [
	archiveName,
	"RESTORE.md",
	"export.json",
	"LICENSE",
	"NOTICE",
] as const;

export interface ExportOptions {
	readonly projectDir: string;
	readonly home: string;
	readonly signal: AbortSignal;
	readonly now?: () => number;
	readonly openMaintenance?: typeof openLocalContainerMaintenance;
	readonly notices?: string | undefined;
	readonly noticeAssets?: (
		revision: string,
	) => Readonly<Record<"LICENSE" | "NOTICE", Asset>>;
	readonly say?: (line: string) => void;
}

export class ExportRefusal extends Error {
	constructor(
		readonly reason: RefusalReason,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options);
	}
}

const when = (at: number) => new Date(at).toISOString();
const keyName = (exportId: string) => `NOD_EXPORT_${exportId.toUpperCase()}`;

const sumsOf = (digests: ReadonlyMap<string, string>) =>
	[...digests].map(([file, digest]) => `${digest}  ${file}\n`).join("");

async function sha256Of(source: Bytes) {
	const hash = createHash("sha256");
	for await (const part of source) hash.update(part);
	return hash.digest("hex");
}

async function digestsIn(folder: string) {
	const digests = new Map<string, string>();
	for (const file of exportFiles)
		digests.set(file, await sha256Of(createReadStream(join(folder, file))));
	return digests;
}

export function exportState(
	{ created, expired, revoked }: ExportRecord,
	at: number,
) {
	if (revoked) return "revoked";
	return expired || at >= created.expiresAtMs ? "expired" : "ready";
}

export async function openNodExports(options: ExportOptions) {
	const {
		now = Date.now,
		openMaintenance = openLocalContainerMaintenance,
		projectDir,
		say = console.log,
		signal,
	} = options;
	const home = await realpath(options.home);
	const maintenance = await openMaintenance({ projectDir, hoboHome: home });
	const layout = exportLayout(home, maintenance.id);
	const sealed = (exportId: string) => join(layout.sealed, exportId);

	async function openLayout() {
		for (const path of Object.values(layout)) await privateDirectory(path);
		return openExportJournal(layout.journal, now);
	}
	const journal = await openLayout().catch(async (error) => {
		await maintenance.close().catch(() => undefined);
		throw error;
	});

	async function ownerOf(): Promise<Digest | undefined> {
		const key = await maintenance.key(backupKeyName, { create: false });
		return (
			key &&
			`sha256:${createHash("sha256").update("hobo nod export owner\0").update(key.export()).digest("hex")}`
		);
	}

	async function requireMaker({ created }: ExportRecord) {
		if ((await ownerOf()) === created.owner) return;
		throw new ExportRefusal(
			"key",
			"Your owner store did not make this export. Sign in to the one that did.",
		);
	}

	async function tidy() {
		await rm(layout.work, { recursive: true, force: true });
		await mkdir(layout.work, { mode: 0o700 });
		const report = await journal.report();
		for (const record of report) {
			const { created, expired, retrieved } = record;
			const { exportId } = created;
			if (expired || exportState(record, now()) !== "expired") continue;
			await rm(sealed(exportId), { recursive: true, force: true });
			if (!retrieved.length) {
				if ((await ownerOf()) !== created.owner) continue;
				await maintenance.key(keyName(exportId), {
					create: false,
					replace: true,
				});
			}
			await journal.record({
				type: "nod.ExportExpired",
				data: { exportId, removedAtMs: now() },
			});
		}
		for (const name of await readdir(layout.sealed))
			if (!exportOf(report, name))
				await rm(sealed(name), { recursive: true, force: true });
	}

	async function exclusive<T>(run: () => Promise<T>) {
		let entered = false;
		try {
			return await withSqliteLease(
				join(layout.root, "run.lease.sqlite"),
				async () => {
					entered = true;
					await tidy();
					return run();
				},
			);
		} catch (error) {
			if (entered) throw error;
			throw new Error(
				"Another export command is running for this installation. Let it finish, then retry.",
				{ cause: error },
			);
		}
	}

	async function build(
		exportId: string,
		backups: NodBackups,
		backup: NonNullable<Awaited<ReturnType<NodBackups["newest"]>>>,
		validMs: number,
	) {
		const { digest, manifest } = backup;
		const { repository, revision, tree } = releaseOf(manifest.revision);
		const work = join(layout.work, exportId);
		await mkdir(work, { mode: 0o700 });
		const notices = (options.noticeAssets ?? noticesOf)(revision);
		for (const name of ["LICENSE", "NOTICE"] as const)
			await copyFile(
				await ensureAsset(
					notices[name],
					layout.assets,
					false,
					options.notices && join(options.notices, name),
				),
				join(work, name),
			);
		const name = keyName(exportId);
		const key = await maintenance.key(name, { create: true });
		if (!key) throw new Error("The owner store did not keep a recovery key.");
		const { bytes, copied, sha256 } = await sealExport(
			join(work, archiveName),
			{
				key,
				copy: (each) => backups.copyContents(backup.path, each),
				modifiedAtMs: manifest.capturedAtMs,
				signal,
			},
		);
		if (copied.digest !== digest)
			throw new Error("The backup changed while it was exported. Try again.");
		const owner = await ownerOf();
		if (!owner) throw new Error("Your owner store has no backup key.");
		const createdAtMs = now();
		const { browser, server, workspace } = manifest.images;
		const described = parseExportManifest({
			format: "hobo-nod-export",
			exportId,
			createdAtMs,
			capturedAtMs: manifest.capturedAtMs,
			source: {
				repository,
				revision,
				tree,
				architecture: manifest.architecture,
			},
			recoveryEntry: maintenance.keyReference(name).slice("owner://".length),
			archive: { name: archiveName, bytes, sha256 },
			images: { browser, server, workspace },
		});
		const write = (file: string, text: string) =>
			writeFile(join(work, file), text, { mode: 0o600, flush: true });
		await write("RESTORE.md", exportGuide(described));
		await write("export.json", `${JSON.stringify(described, null, 2)}\n`);
		const sums = sumsOf(await digestsIn(work));
		await write(sumsName, sums);
		signal.throwIfAborted();
		await rename(work, sealed(exportId));
		await journal.record({
			type: "nod.ExportCreated",
			data: {
				exportId,
				backup: digest,
				archive: sha256,
				sums: `sha256:${createHash("sha256").update(sums).digest("hex")}`,
				owner,
				bytes,
				capturedAtMs: manifest.capturedAtMs,
				createdAtMs,
				expiresAtMs: createdAtMs + validMs,
			},
		});
		return described;
	}

	async function create({
		approve,
		validHours,
	}: {
		readonly approve?: string | undefined;
		readonly validHours: number;
	}) {
		const backups = await openNodBackups({
			projectDir,
			home,
			waitMs: 0,
			signal,
			now,
			say,
			createKey: false,
			openMaintenance: async () => ({
				...maintenance,
				close: async () => undefined,
			}),
		});
		try {
			const backup = await backups.newest();
			if (!backup)
				throw new Error("There is no backup yet. Make one with backup run.");
			const code = backup.digest.slice("sha256:".length);
			if (approve !== code) {
				if (approve !== undefined)
					say("That approval is for another backup. Nothing was exported.");
				say(
					[
						"This would export your whole Nod, with its conversations, files, browser sessions and saved credentials:",
						`  Backup taken: ${when(backup.manifest.capturedAtMs)}`,
						`  Size:         ${(await stat(backup.path)).size} bytes`,
						`  Nod revision: ${backup.manifest.revision}`,
						`  Valid for:    ${validHours} hours`,
						"Whoever has the export and its recovery key can read all of it.",
						`To approve this export, run the same command again with --approve ${code}`,
					].join("\n"),
				);
				return undefined;
			}
			return await exclusive(async () => {
				const exportId = randomBytes(8).toString("hex");
				try {
					return await build(exportId, backups, backup, validHours * hour);
				} catch (error) {
					await rm(join(layout.work, exportId), {
						recursive: true,
						force: true,
					});
					if (await maintenance.key(keyName(exportId), { create: false }))
						say(
							`No export was made. You can delete the unused owner store entry ${maintenance.keyReference(keyName(exportId)).slice("owner://".length)}.`,
						);
					throw error;
				}
			});
		} finally {
			await backups.close();
		}
	}

	async function find(exportId: string) {
		const record = exportOf(await journal.report(), exportId);
		if (!record)
			throw new Error(
				"There is no export with that ID. See export report for the list.",
			);
		return record;
	}

	async function openKey(exportId: string) {
		const name = keyName(exportId);
		const key = await maintenance.key(name, { create: false });
		if (key) return key;
		throw new ExportRefusal(
			"key",
			`Your owner store no longer has ${maintenance.keyReference(name).slice("owner://".length)}. Revoke this export and make a new one.`,
		);
	}

	async function deliver(
		exportId: string,
		sums: string,
		destination: BackupDestination,
	) {
		const folder = sealed(exportId);
		const damaged = (cause?: unknown) =>
			new ExportRefusal(
				"damaged",
				"This export is damaged. Revoke it and make a new one.",
				{ cause },
			);
		const digests = await digestsIn(folder).catch((error) => {
			throw damaged(error);
		});
		const list = await readFile(join(folder, sumsName), "utf8").catch(
			(error) => {
				throw damaged(error);
			},
		);
		const listDigest = createHash("sha256").update(list).digest("hex");
		if (list !== sumsOf(digests) || `sha256:${listDigest}` !== sums)
			throw damaged();
		const files = [...digests, [sumsName, listDigest] as const];
		if (!(await opensWith(join(folder, archiveName), await openKey(exportId))))
			throw new ExportRefusal(
				"key",
				"The recovery key in your owner store does not open this export. Revoke it and make a new one.",
			);
		try {
			await destination.prepare();
			const present = await destination.list();
			if (present.includes(sumsName)) await destination.remove(sumsName);
			for (const [file, digest] of files) {
				const partial = `${file}.partial`;
				if (present.includes(partial)) await destination.remove(partial);
				await destination.write(
					partial,
					createReadStream(join(folder, file)),
					signal,
				);
				const stored = stoppable(destination.read(partial), signal);
				if ((await sha256Of(stored)) !== digest) {
					await destination.remove(partial);
					throw new Error(`${file} could not be read back intact.`);
				}
				await destination.rename(partial, file);
			}
		} catch (error) {
			throw new ExportRefusal(
				"destination",
				`The export was not copied completely. ${error instanceof Error ? error.message : ""} Check that place, then run the same command again.`,
				{ cause: error },
			);
		}
	}

	const retrieve = (exportId: string, destination: BackupDestination) =>
		exclusive(async () => {
			const record = await find(exportId);
			try {
				const state = exportState(record, now());
				if (state !== "ready")
					throw new ExportRefusal(
						state,
						state === "revoked"
							? "This export was revoked. Make a new one."
							: `This export expired at ${when(record.created.expiresAtMs)}. Make a new one.`,
					);
				await requireMaker(record);
				await deliver(exportId, record.created.sums, destination);
			} catch (error) {
				if (error instanceof ExportRefusal)
					await journal.record({
						type: "nod.ExportRefused",
						data: { exportId, reason: error.reason, refusedAtMs: now() },
					});
				throw error;
			}
			await journal.record({
				type: "nod.ExportRetrieved",
				data: { exportId, place: destination.place, retrievedAtMs: now() },
			});
		});

	const revoke = (exportId: string) =>
		exclusive(async () => {
			const record = await find(exportId);
			if (record.revoked) return;
			await requireMaker(record);
			await rm(sealed(exportId), { recursive: true, force: true });
			await maintenance.key(keyName(exportId), {
				create: false,
				replace: true,
			});
			await journal.record({
				type: "nod.ExportRevoked",
				data: { exportId, revokedAtMs: now() },
			});
		});

	return {
		create,
		retrieve,
		revoke,
		folderOf: sealed,
		report: () => journal.report(),
		async close() {
			journal.close();
			await maintenance.close();
		},
	};
}

export async function exportDestination(
	address: string,
	external: boolean,
	home: string,
	exportId: string,
	signal: AbortSignal,
) {
	const folder = `nod-export-${exportId}`;
	if (address.startsWith("ssh://"))
		return backupDestination(
			`${address.replace(/\/+$/u, "")}/${folder}`,
			external,
			home,
			{ signal },
		);
	if (!isAbsolute(address))
		throw new Error(
			"Give --to as an absolute folder or ssh://owner@host/folder. HoBo never puts an export at a web address or in shared storage.",
		);
	return directoryDestination(
		await storeLocation({ store: join(address, folder), external }),
	);
}

export function describeExports(report: ExportReport, at: number) {
	if (!report.length) return "There is no export yet.";
	return report
		.map((record) => {
			const { created, refused, retrieved } = record;
			return [
				`Export ${created.exportId}: ${exportState(record, at)}`,
				`  Backup taken: ${when(created.capturedAtMs)}`,
				`  Made:         ${when(created.createdAtMs)}`,
				`  Expires:      ${when(created.expiresAtMs)}`,
				`  Size:         ${created.bytes} bytes`,
				...retrieved.map(
					({ place, retrievedAtMs }) =>
						`  Retrieved:    ${when(retrievedAtMs)} (${place})`,
				),
				...refused.map(
					({ reason, refusedAtMs }) =>
						`  Refused:      ${when(refusedAtMs)} (${reason})`,
				),
				...(record.revoked
					? [`  Revoked:      ${when(record.revoked.revokedAtMs)}`]
					: []),
			].join("\n");
		})
		.join("\n");
}

const usage =
	"Use: pnpm --silent export <create|retrieve|revoke|report> --home <absolute HoBo home>";

export async function nodExportJournal(home: string, projectDir: string) {
	await requireLocalDeploymentOwner(projectDir);
	const id = createHash("sha256")
		.update(await realpath(projectDir))
		.digest("hex");
	return exportLayout(await realpath(home), id).journal;
}

async function main(args: readonly string[]) {
	const { values, positionals } = parseArgs({
		args: args.filter((arg) => arg !== "--"),
		allowPositionals: true,
		options: {
			home: { type: "string" },
			approve: { type: "string" },
			"valid-hours": { type: "string", default: "24" },
			notices: { type: "string" },
			export: { type: "string" },
			to: { type: "string" },
			"external-store": { type: "boolean", default: false },
		},
	});
	const [action, ...rest] = positionals;
	const { export: exportId, home, to } = values;
	if (!action || rest.length || !home || !isAbsolute(home))
		throw new Error(usage);
	const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
	if (action === "report") {
		console.log(
			describeExports(
				await readExportReport(await nodExportJournal(home, projectDir)),
				Date.now(),
			),
		);
		return;
	}
	if (!["create", "retrieve", "revoke"].includes(action))
		throw new Error(usage);
	const validHours = Number(values["valid-hours"]);
	if (!Number.isSafeInteger(validHours) || validHours < 1 || validHours > 168)
		throw new Error("Give --valid-hours as a whole number from 1 to 168.");
	const stop = new AbortController();
	const chosen = () => {
		if (!exportId || !/^[0-9a-f]{16}$/u.test(exportId))
			throw new Error("Give --export with an ID from export report.");
		return exportId;
	};
	const destination =
		action === "retrieve"
			? await exportDestination(
					to ?? "",
					values["external-store"],
					home,
					chosen(),
					stop.signal,
				)
			: undefined;
	if (action === "revoke") chosen();
	const exports = await openNodExports({
		projectDir,
		home,
		notices: values.notices,
		signal: stop.signal,
	});
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
		process.on(signal, () => stop.abort());
	try {
		if (destination) {
			await exports.retrieve(chosen(), destination);
			console.log(
				"The export was copied, read back and checked. Follow RESTORE.md in that folder.",
			);
		} else if (action === "revoke") {
			await exports.revoke(chosen());
			console.log(
				"The export was deleted here and its recovery key was replaced. Delete any copies you made. HoBo cannot recall a copy that someone already unpacked.",
			);
		} else {
			const made = await exports.create({
				approve: values.approve,
				validHours,
			});
			if (made)
				console.log(
					`Export ${made.exportId} is ready. Nod was not stopped or changed. Its recovery key is the entry ${made.recoveryEntry} in your owner store.`,
				);
		}
	} finally {
		await exports.close().catch((error) => {
			console.error(
				`HoBo could not sign out. ${error instanceof Error ? error.message : ""}`.trim(),
			);
		});
	}
}

if (import.meta.main) {
	try {
		await main(process.argv.slice(2));
	} catch (error) {
		console.error(
			error instanceof Error ? error.message : "The export failed.",
		);
		process.exitCode = 1;
	}
}
