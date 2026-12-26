import { createReadStream } from "node:fs";
import { realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { openLocalContainerMaintenance } from "@hobo/cli/local-container-maintenance";
import { collectUnique } from "@hobo/core/collect-unique";

import { ensureAsset, privateDirectory } from "./assets.mts";
import {
	type BackupManifest,
	type Bytes,
	openBackup,
	readBackupKeyReference,
	vaultKeyFingerprint,
} from "./backup-archive.mts";
import {
	clearWork,
	placeholderSettings,
	runNodScript,
} from "./backup-capture.mts";
import { backupDestination } from "./backup-destination.mts";
import { isDiskFull, stoppable } from "./backup-failure.mts";
import { type BackupHost, backupHost } from "./backup-host.mts";
import {
	inspectInstallation,
	readInstallation,
	readServices,
	restoreServices,
	services,
} from "./backup-installation.mts";
import { openBackupJournal } from "./backup-journal.mts";
import {
	backupKeyName,
	backupLayout,
	onlyBackupCommand,
} from "./backup-vault.mts";
import { availableBytes } from "./host.mts";
import { askNod } from "./ingress.mts";
import { approvedOrigin } from "./public-address.mts";
import {
	type Asset,
	nodRelease,
	type Release,
	restoreScriptOf,
} from "./release.ts";
import {
	countMessages,
	inspectRestoredData,
	type Query,
	setDatabasePassword,
} from "./restore-database.mts";

export const stopPrecisionMs = 1000;
const spareBytes = 256 * 1024 * 1024;
const expansion = 4;

export interface RestoreOptions {
	readonly projectDir: string;
	readonly home: string;
	readonly archive: string;
	readonly sourceStoppedAtMs: number | null;
	readonly release?: Release;
	readonly script?: string | undefined;
	readonly scriptAsset?: Asset;
	readonly signal: AbortSignal;
	readonly onSignedIn?: () => void;
	readonly now?: () => number;
	readonly host?: BackupHost;
	readonly openMaintenance?: typeof openLocalContainerMaintenance;
	readonly free?: (path: string) => Promise<number>;
	readonly signIn?: (token: string) => Promise<number>;
	readonly say?: (line: string) => void;
}

export const requestSession = async (
	token: string,
	home: string,
	projectDir: string,
) =>
	askNod("/api/session", {
		origin: await approvedOrigin(home, projectDir),
		headers: { authorization: `Bearer ${token}` },
		waitMs: 10_000,
	}).then(({ status }) => status);

async function archiveReader(
	address: string,
	home: string,
	signal: AbortSignal,
) {
	if (address.startsWith("ssh://")) {
		const place = await backupDestination(dirname(address), true, home, {
			signal,
		});
		const name = basename(address);
		if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/u.test(name))
			throw new Error("Give --archive as ssh://owner@host/folder/backup.nod.");
		return () => place.read(name);
	}
	if (!isAbsolute(address))
		throw new Error("Give --archive as an absolute path or an ssh:// address.");
	const path = await realpath(address);
	return (): Bytes => createReadStream(path);
}

function readSecrets(settings: string, manifest: BackupManifest) {
	const lines = collectUnique(
		settings.split("\n"),
		(line) => line.slice(0, line.indexOf("=")),
		(first, second) => first === second,
	);
	if (lines.kind === "conflict")
		throw new Error(`The backup holds two values for ${lines.error.key}.`);
	const secret = (name: string) => {
		const value = lines.entries.get(name)?.slice(name.length + 1);
		if (!value) throw new Error(`The backup holds no ${name}.`);
		return value;
	};
	const secrets = {
		NOD_AUTH_TOKEN: secret("NOD_AUTH_TOKEN"),
		NOD_VAULT_KEY: secret("NOD_VAULT_KEY"),
		NOD_POSTGRES_PASSWORD: secret("NOD_POSTGRES_PASSWORD"),
	};
	if (
		vaultKeyFingerprint(secrets.NOD_VAULT_KEY) !== manifest.vaultKeyFingerprint
	)
		throw new Error("The Vault key in this backup is not the one it names.");
	return secrets;
}

export const databaseQuery =
	(host: BackupHost, postgres: string): Query =>
	(sql) =>
		host.feed(
			sql,
			"exec",
			"--interactive",
			postgres,
			"psql",
			"--no-psqlrc",
			"--username=nod",
			"--dbname=nod",
			"--set=ON_ERROR_STOP=1",
			"-qAt",
		);

async function postgresOf(host: BackupHost, projectName: string) {
	const found = await readServices(host, projectName);
	const postgres = found.find(({ service }) => service === "postgres");
	if (!postgres) throw new Error("The restored database has no container.");
	return postgres.id;
}

export async function restoreNod(options: RestoreOptions) {
	const {
		archive,
		free = availableBytes,
		now = Date.now,
		openMaintenance = openLocalContainerMaintenance,
		projectDir,
		release = nodRelease,
		say = console.log,
		signal,
		sourceStoppedAtMs,
	} = options;
	const startedAtMs = now();
	if (sourceStoppedAtMs !== null && sourceStoppedAtMs > startedAtMs)
		throw new Error("--source-stopped is in the future.");
	const home = await realpath(options.home);
	const host = options.host ?? backupHost(home);
	const signIn =
		options.signIn ??
		((token: string) => requestSession(token, home, projectDir));
	const read = await archiveReader(archive, home, signal);
	const { keyRef } = await readBackupKeyReference(read());
	const maintenance = await openMaintenance({ projectDir, hoboHome: home });
	options.onSignedIn?.();
	const { id, projectName } = maintenance;
	const layout = backupLayout(home, id);
	const staged = join(layout.work, "staged");

	async function savedKey() {
		const key = await maintenance.savedKey(keyRef, backupKeyName);
		if (key) return key;
		throw new Error(
			`Your owner store has no ${keyRef.slice("owner://".length)}, and this backup needs it. Connect the owner store of the original installation, or recover that entry from its history.`,
		);
	}

	async function accept(manifest: BackupManifest) {
		if (manifest.revision !== release.revision)
			throw new Error(
				`This backup is from Nod ${manifest.revision}, and this folder holds ${release.revision}. Restore it with the examples/nod folder of that revision.`,
			);
		if (
			sourceStoppedAtMs !== null &&
			sourceStoppedAtMs + stopPrecisionMs <= manifest.capturedAtMs
		)
			throw new Error(
				"--source-stopped is earlier than this backup. Give the time you last stopped the original, or unknown.",
			);
		const source = await readServices(host, manifest.project);
		if (manifest.project !== projectName && source.length)
			throw new Error(
				"The original Nod still has services on this computer. Run hobo down in its folder first.",
			);
		const bytes = Object.values(manifest.items).reduce(
			(sum, item) => sum + item.bytes,
			0,
		);
		await requireSpace(layout.root, bytes);
		if (maintenance.unfinishedRestore()) return;
		const root = await host.docker("info", "--format", "{{.DockerRootDir}}");
		await requireSpace(root, expansion * bytes);
	}

	async function requireSpace(path: string, bytes: number) {
		const available = await free(path).catch(() => undefined);
		const needed = bytes + spareBytes;
		if (available !== undefined && !(available >= needed))
			throw new Error(
				`This restore needs up to ${Math.ceil(needed / 1e6)} MB of free disk in ${path} and ${Math.floor(available / 1e6)} MB is free. Nothing was changed.`,
			);
	}

	async function load(
		{ digest, manifest }: Awaited<ReturnType<typeof openBackup>>,
		secrets: ReturnType<typeof readSecrets>,
		script: string,
		journal: ReturnType<typeof openBackupJournal>,
	) {
		say("The backup is complete. Restoring it into this empty project.");
		await writeFile(join(staged, ".env"), placeholderSettings(projectName), {
			mode: 0o600,
		});
		const errors = await runNodScript(
			{
				composePath: join(projectDir, "local.compose.json"),
				host,
				revision: release.revision,
				script,
				signal,
				work: layout.work,
			},
			[staged, projectName],
		);
		signal.throwIfAborted();
		if (errors !== undefined)
			throw new Error(
				/no space left|quota exceeded/iu.test(errors)
					? "The disk filled up during the restore. Free some space, then restore again."
					: "Nod’s own restore command did not finish. Check that Docker is healthy, then restore again.",
			);
		await restoreServices(host, projectName, ["postgres"]).catch((cause) => {
			throw new Error(
				"The restored database did not start. HoBo removed what it loaded. Check that Docker is healthy, then restore again.",
				{ cause },
			);
		});
		const postgres = await postgresOf(host, projectName);
		const ask = databaseQuery(host, postgres);
		await setDatabasePassword(ask, secrets.NOD_POSTGRES_PASSWORD);
		const data = await inspectRestoredData(ask, secrets.NOD_VAULT_KEY);
		await host.docker("stop", postgres);
		await host.docker("rm", postgres);
		const networks = await host.docker(
			"network",
			"ls",
			"--quiet",
			"--filter",
			`label=com.docker.compose.project=${projectName}`,
		);
		if (networks) await host.docker("network", "rm", ...networks.split("\n"));
		signal.throwIfAborted();
		await journal.record({
			type: "nod.BackupRestoreLoaded",
			data: {
				archive: digest,
				capturedAtMs: manifest.capturedAtMs,
				startedAtMs,
				loadedAtMs: now(),
				sourceStoppedAtMs,
				...data,
			},
		});
		return data;
	}

	async function check(
		loaded: NonNullable<
			Awaited<
				ReturnType<ReturnType<typeof openBackupJournal>["report"]>
			>["loaded"]
		>,
		{ manifest, settings }: Awaited<ReturnType<typeof openBackup>>,
		journal: ReturnType<typeof openBackupJournal>,
	) {
		const old = readSecrets(settings, manifest);
		const found = await readServices(host, projectName);
		if (
			!services.every((name) =>
				found.some(({ ready, service }) => ready && service === name),
			)
		)
			throw new Error(
				"The data is restored, but Nod is not fully running. Run hobo up, then run this command again.",
			);
		const { secrets } = await inspectInstallation(
			host,
			await readInstallation(maintenance),
		);
		if (secrets.NOD_VAULT_KEY !== old.NOD_VAULT_KEY)
			throw new Error("Nod does not run with the Vault key of this backup.");
		if (
			secrets.NOD_AUTH_TOKEN === old.NOD_AUTH_TOKEN ||
			(await signIn(old.NOD_AUTH_TOKEN)) !== 401
		)
			throw new Error(
				"Nod still accepts the original access token. Run hobo up --rotate-access, then run this command again.",
			);
		if ((await signIn(secrets.NOD_AUTH_TOKEN)) !== 200)
			throw new Error(
				"Nod did not accept its new access token. Run hobo up, then run this command again.",
			);
		const ask = databaseQuery(host, await postgresOf(host, projectName));
		if ((await countMessages(ask)) < loaded.messages)
			throw new Error(
				"Nod shows fewer messages than the restore loaded. Keep the backup, and restore it into a new project folder.",
			);
		await clearWork(host, layout.work);
		const { archive, capturedAtMs, lastChangeAtMs, messages, sealedValues } =
			loaded;
		await journal.record({
			type: "nod.BackupRestoreVerified",
			data: {
				archive,
				capturedAtMs,
				lastChangeAtMs,
				leftovers: (await relatedContainers()).size - services.length,
				loadedAtMs: loaded.loadedAtMs,
				messages,
				sealedValues,
				sourceStoppedAtMs: loaded.sourceStoppedAtMs,
				startedAtMs: loaded.startedAtMs,
				verifiedAtMs: now(),
			},
		});
	}

	const listed = async (...args: string[]) =>
		(await host.docker(...args)).split("\n").filter(Boolean);
	const projectVolumes = () =>
		listed("volume", "ls", "--quiet", "--filter", `name=^${projectName}_`);

	async function relatedContainers() {
		const filters = [
			`label=com.docker.compose.project=${projectName}`,
			...(await projectVolumes()).map((name) => `volume=${name}`),
		];
		const found = await Promise.all(
			filters.map((filter) =>
				listed("ps", "--all", "--quiet", "--filter", filter),
			),
		);
		return new Set(found.flat());
	}

	async function restore() {
		await clearWork(host, layout.work);
		const journal = openBackupJournal(layout.journal, now);
		try {
			const key = await savedKey();
			const source = () => stoppable(read(), signal);
			const { loaded } = await journal.report();
			if (
				loaded &&
				!maintenance.unfinishedRestore() &&
				(await projectVolumes()).length
			) {
				const opened = await openBackup(source(), { key });
				if (opened.digest === loaded.archive) {
					await check(loaded, opened, journal);
					return "verified";
				}
			}
			const script = await ensureAsset(
				options.scriptAsset ?? restoreScriptOf(release.revision),
				layout.root,
				false,
				options.script,
			);
			say("Checking the whole backup before anything is restored.");
			const opened = await openBackup(source(), { key, into: staged, accept });
			const secrets = readSecrets(opened.settings, opened.manifest);
			const data = await maintenance.restore({
				source: `owner://${keyRef.slice("owner://".length)}`,
				secrets,
				load: () => load(opened, secrets, script, journal),
			});
			say(
				`Restored ${data.messages} messages. The saved Vault key opened all ${data.sealedValues} protected values. Nod is not running yet.`,
			);
			return "loaded";
		} catch (error) {
			if (signal.aborted)
				throw new Error(
					"The restore was interrupted. Run the same command again.",
					{ cause: error },
				);
			if (isDiskFull(error instanceof Error ? error : undefined))
				throw new Error(
					"The disk is full. Free some space, then restore again.",
					{ cause: error },
				);
			throw error;
		} finally {
			journal.close();
			await rm(layout.work, { recursive: true, force: true });
		}
	}

	try {
		for (const path of [layout.root, layout.journal, layout.work])
			await privateDirectory(path);
		return await onlyBackupCommand(layout, restore);
	} finally {
		await maintenance.close().catch((error) => {
			say(
				`HoBo could not sign out. ${error instanceof Error ? error.message : ""}`.trim(),
			);
		});
	}
}
