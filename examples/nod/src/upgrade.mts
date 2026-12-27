import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
	openLocalContainerMaintenance,
	requireLocalDeploymentOwner,
} from "@hobo/cli/local-container-maintenance";
import { constantTimeEqual } from "@hobo/core/constant-time";
import { isJsonObject, isJsonString, parseJsonValue } from "@hobo/core/json";
import { withSqliteLease } from "@hobo/data-sqlite";
import { ensureAsset, present, privateDirectory } from "./assets.mts";
import { nodBackupJournal, openNodBackups } from "./backup.mts";
import { isIdle } from "./backup-capture.mts";
import { type BackupHost, backupHost } from "./backup-host.mts";
import {
	inspectInstallation,
	readInstallation,
	readServices,
	refuseOverrides,
	services,
} from "./backup-installation.mts";
import { readBackupReport } from "./backup-journal.mts";
import { backupKeyName } from "./backup-vault.mts";
import { removeWhenInterrupted } from "./cleanup.mts";
import {
	availableBytes,
	hostCommands,
	requireBuildSpace,
	requireImageBuilder,
	requireSupportedHost,
} from "./host.mts";
import { upgradeLayout } from "./layouts.mts";
import { prepareImages } from "./prepare-images.mts";
import { copyProject, pinFolder, pinnedRevisionOf } from "./project-folder.mts";
import { proxySettings, useProxy, warnWithoutDaemonProxy } from "./proxy.mts";
import {
	type Release,
	releaseOf,
	releases,
	restoreScriptOf,
} from "./release.ts";
import { databaseQuery, requestSession, restoreNod } from "./restore.mts";
import {
	type Attempt,
	type FailureReason,
	openUpgradeJournal,
	type Prepared,
	readUpgradeReport,
	type UpgradeJournal,
	type UpgradeReport,
} from "./upgrade-journal.mts";
import { difference, observe } from "./upgrade-observation.mts";
import { checkUpgrade, UpgradeRefused } from "./upgrade-preflight.mts";
import { forbidOlderRevision } from "./upgraded-revision.mts";

const day = 86_400_000;
const minute = 60_000;
const pollMs = 2000;
const firstInstallBytes = 10 * 1024 ** 3;
const spareBytes = 512 * 1024 ** 2;
const expansion = 4;
const toolFolder = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface Deployment {
	readonly down: (folder: string) => Promise<void>;
	readonly prepare: (folder: string, release: Release) => Promise<void>;
	readonly restoreScript: (release: Release) => Promise<string>;
	readonly up: (folder: string) => Promise<void>;
}

export interface UpgradeOptions {
	readonly folder: string;
	readonly home: string;
	readonly recoveryFolder: string;
	readonly approve?: string | undefined;
	readonly injectFailure?: boolean;
	readonly waitMs: number;
	readonly signal: AbortSignal;
	readonly deployment: Deployment;
	readonly now?: () => number;
	readonly host?: BackupHost;
	readonly openMaintenance?: typeof openLocalContainerMaintenance;
	readonly openBackups?: typeof openNodBackups;
	readonly restore?: typeof restoreNod;
	readonly free?: (path: string) => Promise<number>;
	readonly signIn?: (token: string, projectDir: string) => Promise<number>;
	readonly say?: (line: string) => void;
}

class VerificationFailure extends Error {
	constructor(readonly reason: FailureReason) {
		super(`The upgraded Nod failed its check: ${reason}.`);
	}
}

export async function withUpgrades<T>(
	home: string,
	now: () => number,
	run: (journal: UpgradeJournal) => Promise<T>,
) {
	const layout = upgradeLayout(home);
	for (const path of Object.values(layout)) await privateDirectory(path);
	let entered = false;
	return withSqliteLease(join(layout.root, "run.lease.sqlite"), async () => {
		entered = true;
		const journal = openUpgradeJournal(layout.journal, now);
		try {
			return await run(journal);
		} finally {
			journal.close();
		}
	}).catch((error) => {
		if (entered) throw error;
		throw new Error(
			"Another upgrade command is running. Let it finish, then retry.",
			{ cause: error },
		);
	});
}

const projectOf = async (folder: string) =>
	createHash("sha256")
		.update(await realpath(folder))
		.digest("hex");

const projectNameOf = (project: string) => `hobo-${project.slice(0, 20)}`;

const sameImages = (first: Prepared["images"], second: Prepared["images"]) =>
	first.server === second.server &&
	first.workspace === second.workspace &&
	first.browser === second.browser;

export function approvalOf(
	project: string,
	from: string,
	{ images, revision, validUntilMs }: Prepared,
) {
	const plan = [
		project,
		from,
		revision,
		images.server,
		images.workspace,
		images.browser,
		validUntilMs,
	];
	return createHash("sha256").update(JSON.stringify(plan)).digest("hex");
}

const canaryPassed = (
	{ attempts }: UpgradeReport,
	from: string,
	prepared: Prepared,
) =>
	attempts.some(
		({ started, verified }) =>
			verified &&
			started.canary &&
			started.from === from &&
			started.to === prepared.revision &&
			sameImages(started.images, prepared.images),
	);

export async function upgradeNod(options: UpgradeOptions) {
	const {
		deployment,
		free = availableBytes,
		now = Date.now,
		openBackups = openNodBackups,
		openMaintenance = openLocalContainerMaintenance,
		recoveryFolder,
		restore = restoreNod,
		say = console.log,
		signal,
		waitMs,
	} = options;
	const home = await realpath(options.home);
	const folder = await realpath(options.folder);
	const host = options.host ?? backupHost(home);
	const signIn =
		options.signIn ??
		((token: string, projectDir: string) =>
			requestSession(token, home, projectDir));
	const project = await projectOf(folder);

	async function platformOf(image: string) {
		return host.docker(
			"image",
			"inspect",
			"--format",
			"{{.Os}}/{{.Architecture}} {{.Id}}",
			image,
		);
	}

	async function preparedPlatforms(prepared: Prepared | undefined) {
		if (!prepared) return undefined;
		const { images } = releaseOf(prepared.revision);
		const found = await Promise.all(
			(["server", "workspace", "browser"] as const).map(async (name) => {
				const [platform, id] = (
					await platformOf(images[name]).catch(() => "")
				).split(" ");
				return id === prepared.images[name] ? platform : undefined;
			}),
		);
		const platforms = found.filter((platform) => platform !== undefined);
		return platforms.length === found.length ? platforms : undefined;
	}

	async function sessions(maintenance: Maintenance, projectDir = folder) {
		const installation = await readInstallation(maintenance);
		const found = await inspectInstallation(host, installation);
		const ready = services.every((name) =>
			found.containers.some((each) => each.service === name && each.ready),
		);
		return {
			...found,
			accepted:
				ready &&
				(await signIn(found.secrets.NOD_AUTH_TOKEN, projectDir)) === 200,
		};
	}

	type Maintenance = Awaited<ReturnType<typeof openMaintenance>>;

	async function observed(
		found: Awaited<ReturnType<typeof inspectInstallation>>,
		untilMs: number,
	) {
		const postgres = found.containers.find(
			({ service }) => service === "postgres",
		);
		return observe({
			containers: found.containers,
			host,
			query: databaseQuery(host, postgres?.id ?? ""),
			signal,
			untilMs,
			vaultKey: found.secrets.NOD_VAULT_KEY,
		});
	}

	async function runningNods() {
		const found = await host.docker(
			"ps",
			"--format",
			'{{.Label "com.docker.compose.project"}}',
			"--filter",
			"label=com.docker.compose.service=server",
			"--filter",
			"label=org.opencontainers.image.revision",
		);
		return found
			.split("\n")
			.filter((name) => /^hobo-[0-9a-f]{20}$/u.test(name));
	}

	async function requireOneScheduler(projectName: string) {
		const running = await runningNods();
		if (running.length !== 1 || running[0] !== projectName)
			throw new VerificationFailure("scheduler");
	}

	async function recoveryFolderUnused(from: Release) {
		if (!(await present(recoveryFolder))) return true;
		const pinned = await pinnedRevisionOf(recoveryFolder).catch(() => "");
		if (pinned !== from.revision) return false;
		const name = projectNameOf(await projectOf(recoveryFolder));
		const volumes = await host.docker(
			"volume",
			"ls",
			"--quiet",
			"--filter",
			`name=^${name}_`,
		);
		const { lastRestore, loaded } = await readBackupReport(
			await nodBackupJournal(home, recoveryFolder),
		);
		return (
			!volumes &&
			!lastRestore &&
			!loaded &&
			!(await readServices(host, name)).length
		);
	}

	async function readyRecovery(source: Maintenance, from: Release) {
		say(`Preparing ${recoveryFolder}, in case the upgrade fails.`);
		try {
			if (!(await present(recoveryFolder)))
				await copyProject(toolFolder, recoveryFolder, from.revision);
			await deployment.restoreScript(from);
			await deployment.prepare(recoveryFolder, from);
			const maintenance = await openMaintenance({
				projectDir: recoveryFolder,
				hoboHome: home,
			});
			try {
				const key = source.keyReference(backupKeyName);
				if (!(await maintenance.savedKey(key, backupKeyName)))
					throw new Error(
						`The owner store of that folder has no ${key.slice("owner://".length)}.`,
					);
			} finally {
				await maintenance.close();
			}
		} catch (error) {
			throw new Error(
				`Nod was not stopped, because ${recoveryFolder} is not ready for a recovery. Connect the owner store that this Nod uses for that folder too, then run this command again.`,
				{ cause: error },
			);
		}
	}

	const withBackups = async <T,>(
		maintenance: Maintenance,
		release: Release,
		createKey: boolean,
		use: (backups: Awaited<ReturnType<typeof openNodBackups>>) => Promise<T>,
	) => {
		const backups = await openBackups({
			projectDir: folder,
			home,
			host,
			release,
			waitMs,
			now,
			signal,
			createKey,
			free,
			say: () => undefined,
			openMaintenance: async () => ({
				...maintenance,
				close: async () => undefined,
			}),
		});
		try {
			return await use(backups);
		} finally {
			await backups.close();
		}
	};

	async function measure(
		journal: UpgradeJournal,
		maintenance: Maintenance,
		from: Release,
	) {
		const report = await journal.report();
		const target = releases.at(-1);
		const prepared =
			report.prepared?.revision === target?.revision
				? report.prepared
				: undefined;
		const canary = report.canaries.has(project);
		if (options.injectFailure && !canary)
			throw new Error("Only a canary can be made to fail on purpose.");
		say("Checking the newest backup and this computer. Nod keeps running.");
		const { interrupted } = await readBackupReport(
			await nodBackupJournal(home, folder),
		);
		const backup = await withBackups(maintenance, from, false, (backups) =>
			backups.newest(),
		).catch(() => undefined);
		const bytes = Object.values(backup?.manifest.items ?? {}).reduce(
			(sum, item) => sum + item.bytes,
			0,
		);
		const dockerRoot = await host
			.docker("info", "--format", "{{.DockerRootDir}}")
			.catch(() => "");
		const homeBytes = expansion * bytes + spareBytes;
		const dockerBytes = expansion * bytes + firstInstallBytes;
		const devices = await Promise.all(
			[home, dockerRoot].map((path) =>
				stat(path).then(
					({ dev }) => dev,
					() => undefined,
				),
			),
		);
		const oneDisk = devices.includes(undefined) || devices[0] === devices[1];
		const approval = prepared && approvalOf(project, from.revision, prepared);
		const reasons = checkUpgrade(
			{
				newerRevision: releases.indexOf(from) < releases.length - 1,
				hostPlatform: await host
					.docker("version", "--format", "{{.Server.Os}}/{{.Server.Arch}}")
					.catch(() => undefined),
				imagePlatforms: await preparedPlatforms(prepared),
				validUntilMs: prepared?.validUntilMs,
				archiveMatches:
					!interrupted &&
					backup?.manifest.revision === from.revision &&
					backup.manifest.project === maintenance.projectName,
				healthy: await sessions(maintenance).then(
					({ accepted }) => accepted,
					() => false,
				),
				recoveryFolderUnused: await recoveryFolderUnused(from),
				onlyNod: (await runningNods()).every(
					(name) => name === maintenance.projectName,
				),
				disks: [
					{
						available: await free(home).catch(() => undefined),
						required: homeBytes + (oneDisk ? dockerBytes : 0),
					},
					{
						available: await free(dockerRoot).catch(() => undefined),
						required: dockerBytes + (oneDisk ? homeBytes : 0),
					},
				],
				canary,
				passedCanary:
					prepared !== undefined &&
					canaryPassed(report, from.revision, prepared),
				approved: approval !== undefined && options.approve === approval,
			},
			now(),
		);
		if (reasons.join() === "owner-approval-required")
			say(
				`Review the canary with upgrade report. To approve this upgrade of ${folder} from Nod ${from.revision} to ${prepared?.revision}, add --approve ${approval}`,
			);
		if (reasons.length || !prepared) throw new UpgradeRefused(reasons);
		return { canary, prepared };
	}

	async function freezeWriters(
		maintenance: Maintenance,
		beforeStopping: () => Promise<void>,
	) {
		const deadline = now() + waitMs;
		for (;;) {
			signal.throwIfAborted();
			const frozen = await maintenance.exclusive(async () => {
				const found = await inspectInstallation(
					host,
					await readInstallation(maintenance),
				);
				if (!(await isIdle(host, found))) return undefined;
				await beforeStopping();
				for (const name of ["ingress", "server", "browser", "workspace"])
					for (const { id, service } of found.containers)
						if (service === name) await host.docker("stop", id);
				return found;
			});
			if (frozen) return frozen;
			if (now() >= deadline)
				throw new Error(
					"Nod is still working on a reply or task. Try again later, or allow more time with --wait-minutes.",
				);
			await sleep(pollMs, undefined, { signal });
		}
	}

	async function stopEverything(directory: string, projectName: string) {
		await deployment.down(directory);
		if ((await readServices(host, projectName)).some(({ running }) => running))
			throw new Error(
				`Nod is still running in ${directory}. Nothing else was started. Run hobo down there, then run this command again.`,
			);
	}

	async function undo(
		journal: UpgradeJournal,
		{ started }: Attempt,
		projectName: string,
	) {
		say("Starting the earlier Nod again. Its data was not changed.");
		const release = releaseOf(started.from);
		await pinFolder(folder, release.revision);
		await deployment.prepare(folder, release);
		await stopEverything(folder, projectName);
		await deployment.up(folder);
		await journal.record({
			type: "nod.UpgradeUndone",
			data: { project, undoneAtMs: now() },
		});
	}

	async function lastAttempt(journal: UpgradeJournal) {
		const { attempts } = await journal.report();
		return attempts.find(({ started }) => started.project === project);
	}

	async function freshAttempt(journal: UpgradeJournal) {
		const attempt = await lastAttempt(journal);
		if (!attempt) throw new Error("The upgrade was not recorded.");
		return attempt;
	}

	async function recover(
		journal: UpgradeJournal,
		attempt: Attempt,
		projectName: string,
		reason: FailureReason,
	) {
		const { migration, started } = attempt;
		if (!migration) throw new Error("The upgrade recorded no backup.");
		say(
			`The upgrade failed (${reason}). Stopping the upgraded Nod and restoring the earlier one into ${started.recoveryFolder}.`,
		);
		await stopEverything(folder, projectName);
		await forbidOlderRevision(home, project, started.to);
		if (!attempt.failed)
			await journal.record({
				type: "nod.UpgradeFailed",
				data: { project, reason, stoppedAtMs: now() },
			});
		const failed = (await freshAttempt(journal)).failed;
		const release = releaseOf(started.from);
		const target = started.recoveryFolder;
		if (!(await present(target)))
			await copyProject(toolFolder, target, release.revision);
		await deployment.prepare(target, release);
		const targetName = projectNameOf(await projectOf(target));
		const script = await deployment.restoreScript(release);
		const restoreArchive = () =>
			restore({
				script,
				projectDir: target,
				home,
				host,
				release,
				archive: migration.archivePath,
				sourceStoppedAtMs: failed?.stoppedAtMs ?? null,
				signal,
				now,
				free,
				signIn: (token) => signIn(token, target),
				say,
				openMaintenance,
			});
		const { lastRestore, loaded } = await readBackupReport(
			await nodBackupJournal(home, target),
		);
		const maintenance = await openMaintenance({
			projectDir: target,
			hoboHome: home,
		});
		try {
			if (!lastRestore && (!loaded || maintenance.unfinishedRestore()))
				await restoreArchive();
			if ((await runningNods()).some((name) => name !== targetName))
				throw new Error(
					"Another Nod server runs on this computer. Run hobo down in its folder, then run this command again.",
				);
			await deployment.up(target);
			const found = await sessions(maintenance, target);
			if (!found.accepted) throw new VerificationFailure("owner-session");
			const after = await observed(found, migration.startedAtMs);
			const changed = difference(migration.before, after, {
				usedSince: lastRestore !== undefined,
			});
			if (changed || after.schemaSha256 !== migration.before.schemaSha256)
				throw new Error(
					`The restored Nod in ${target} differs from the one before the upgrade: ${changed ?? "schema"}. Compare it with the backup ${migration.archivePath} before you use it.`,
				);
			if (!lastRestore && (await restoreArchive()) !== "verified")
				throw new Error(
					"The restored Nod is not verified yet. Run this command again.",
				);
			await requireOneScheduler(targetName);
			await journal.record({
				type: "nod.UpgradeRecovered",
				data: {
					project,
					recoveredProject: maintenance.id,
					after,
					downtimeMs: now() - started.stoppingAtMs,
					recoveredAtMs: now(),
				},
			});
		} finally {
			await maintenance.close();
		}
		say(
			`The earlier Nod runs again from ${target}. Use that folder from now on, and sign in with its new access token. The upgraded volumes were kept and stay stopped.`,
		);
		return "recovered" as const;
	}

	async function verifyUpgrade(
		maintenance: Maintenance,
		{ migration, started }: Attempt,
		token: string,
	) {
		const found = await sessions(maintenance).catch(() => {
			throw new VerificationFailure("start");
		});
		const { images } = found;
		if (
			images.server !== started.images.server ||
			images.workspace !== started.images.workspace ||
			images.browser !== started.images.browser
		)
			throw new VerificationFailure("start");
		if (
			!found.accepted ||
			!constantTimeEqual(found.secrets.NOD_AUTH_TOKEN, token)
		)
			throw new VerificationFailure("owner-session");
		if (!migration) throw new VerificationFailure("start");
		const downtimeMs = now() - started.stoppingAtMs;
		const after = await observed(found, migration.startedAtMs);
		const changed = difference(migration.before, after);
		if (changed) throw new VerificationFailure(changed);
		await requireOneScheduler(maintenance.projectName);
		const migrated = after.schemaSha256 !== migration.before.schemaSha256;
		if (options.injectFailure) {
			say(
				`Failing on purpose. The database ${migrated ? "was" : "was not"} migrated.`,
			);
			throw new VerificationFailure("injected");
		}
		return { after, downtimeMs, migrated };
	}

	async function start(
		journal: UpgradeJournal,
		maintenance: Maintenance,
		from: Release,
	) {
		const { canary, prepared } = await measure(journal, maintenance, from);
		await readyRecovery(maintenance, from);
		const target = releaseOf(prepared.revision);
		const recordStart = () =>
			journal.record({
				type: "nod.UpgradeStarted",
				data: {
					project,
					folder,
					recoveryFolder,
					from: from.revision,
					to: target.revision,
					images: prepared.images,
					canary,
					stoppingAtMs: now(),
				},
			});
		let token = "";
		try {
			const frozen = await freezeWriters(maintenance, recordStart);
			token = frozen.secrets.NOD_AUTH_TOKEN;
			const frozenAtMs = now();
			const before = await observed(frozen, frozenAtMs);
			say("Nod is stopped for the upgrade. Taking its last backup.");
			const backup = await withBackups(
				maintenance,
				from,
				false,
				async (backups) => {
					await backups.run();
					return backups.newest();
				},
			);
			if (!backup || backup.manifest.capturedAtMs < frozenAtMs)
				throw new Error("The last backup was not recorded.");
			await stopEverything(folder, maintenance.projectName);
			await pinFolder(folder, target.revision);
			await deployment.prepare(folder, target);
			signal.throwIfAborted();
			await journal.record({
				type: "nod.UpgradeMigrationStarted",
				data: {
					project,
					archive: backup.digest,
					archivePath: backup.path,
					before,
					startedAtMs: now(),
				},
			});
		} catch (error) {
			const attempt = await lastAttempt(journal);
			if (!attempt || attempt.verified || attempt.undone) throw error;
			await undo(journal, attempt, maintenance.projectName).catch(() => {
				throw new Error(
					"The upgrade stopped before the new Nod started, and the earlier Nod did not start again. Run this command again.",
					{ cause: error },
				);
			});
			throw new Error(
				"The upgrade stopped before the new Nod started. The earlier Nod runs again.",
				{ cause: error },
			);
		}
		const attempt = await freshAttempt(journal);
		try {
			await forbidOlderRevision(home, project, target.revision);
			say("Starting the new Nod. It migrates its database now.");
			await deployment.up(folder).catch(() => {
				throw new VerificationFailure("start");
			});
			const { after, downtimeMs, migrated } = await verifyUpgrade(
				maintenance,
				attempt,
				token,
			);
			await journal.record({
				type: "nod.UpgradeVerified",
				data: { project, after, migrated, downtimeMs, verifiedAtMs: now() },
			});
			return "upgraded" as const;
		} catch (error) {
			if (error instanceof Error) say(error.message);
			return recover(
				journal,
				attempt,
				maintenance.projectName,
				error instanceof VerificationFailure ? error.reason : "interrupted",
			);
		}
	}

	return withUpgrades(home, now, async (journal) => {
		const attempt = await lastAttempt(journal);
		if (attempt?.recovered)
			throw new Error(
				`This Nod was restored into ${attempt.started.recoveryFolder}. Upgrade that folder instead.`,
			);
		if (attempt && !attempt.verified && !attempt.undone) {
			const projectName = projectNameOf(project);
			if (attempt.migration)
				return recover(
					journal,
					attempt,
					projectName,
					attempt.failed?.reason ?? "interrupted",
				);
			await undo(journal, attempt, projectName);
			return "undone" as const;
		}
		const maintenance = await openMaintenance({
			projectDir: folder,
			hoboHome: home,
		});
		try {
			return await start(
				journal,
				maintenance,
				releaseOf(await pinnedRevisionOf(folder)),
			);
		} finally {
			await maintenance.close();
		}
	});
}

async function runNode(folder: string, home: string, args: readonly string[]) {
	const child = spawn(process.execPath, args, {
		cwd: folder,
		env: { ...process.env, HOBO_HOME: home },
		stdio: "inherit",
	});
	const [status] = await once(child, "close");
	if (status !== 0)
		throw new Error(`${basename(args[0] ?? "")} did not finish.`);
}

async function approvedModel(home: string, folder: string) {
	const path = join(
		home,
		"local-containers",
		`${await projectOf(folder)}.json`,
	);
	const approval = parseJsonValue(await readFile(path, "utf8"));
	const assets = isJsonObject(approval) ? approval.assets : undefined;
	const model = isJsonObject(assets) ? assets.MODEL_PATH : undefined;
	const found = isJsonObject(model) ? model.path : undefined;
	if (!isJsonString(found)) throw new Error(`Prepare Nod in ${folder} first.`);
	return found;
}

const assetFolder = (home: string, { revision }: Release) =>
	join(upgradeLayout(home).assets, revision);

export function localDeployment(home: string, model: string): Deployment {
	const hobo = join(
		dirname(fileURLToPath(import.meta.resolve("@hobo/cli"))),
		"bin",
		"hobo.js",
	);
	return {
		down: (folder) => runNode(folder, home, [hobo, "down"]),
		up: (folder) => runNode(folder, home, [hobo, "up"]),
		restoreScript: (release) =>
			ensureAsset(
				restoreScriptOf(release.revision),
				assetFolder(home, release),
				false,
			),
		async prepare(folder, release) {
			await rm(join(folder, ".assets", release.proxy.name), { force: true });
			await runNode(folder, home, [
				"prepare.mts",
				"--approve-local",
				"--offline",
				"--home",
				home,
				"--proxy",
				join(assetFolder(home, release), release.proxy.name),
				"--model",
				model,
			]);
		},
	};
}

async function saveAssets(home: string, offline: boolean) {
	for (const release of releases) {
		const directory = assetFolder(home, release);
		await privateDirectory(directory);
		await ensureAsset(release.proxy, directory, offline);
		await ensureAsset(restoreScriptOf(release.revision), directory, offline);
	}
}

async function prepareCandidate(home: string, offline: boolean) {
	const target = releases.at(-1);
	if (!target) throw new Error("HoBo knows no Nod release.");
	const outbound = proxySettings(offline ? {} : process.env);
	if (outbound.proxied) useProxy(outbound.variables);
	const scratch = await mkdtemp(join(tmpdir(), "nod-upgrade-"));
	const forgetScratch = removeWhenInterrupted(scratch);
	try {
		const run = hostCommands(scratch, outbound.variables);
		await requireSupportedHost(run);
		await saveAssets(home, offline);
		if (!offline) {
			await requireImageBuilder(run);
			if (outbound.proxied) await warnWithoutDaemonProxy(run);
			await requireBuildSpace(run, target);
		}
		const { browser, server, workspace } = await prepareImages(
			run,
			scratch,
			target,
			offline,
			outbound.buildOptions,
		);
		return {
			revision: target.revision,
			images: { browser, server, workspace },
		};
	} finally {
		await rm(scratch, { recursive: true, force: true });
		forgetScratch();
	}
}

const when = (at: number) => new Date(at).toISOString();
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

function describeAttempt({
	failed,
	migration,
	recovered,
	started,
	undone,
	verified,
}: Attempt) {
	const kept = (same: boolean) =>
		same ? "unchanged" : "changed after the restore";
	const checked = verified?.after ?? recovered?.after;
	const downtimeMs = verified?.downtimeMs ?? recovered?.downtimeMs;
	const outcome = verified
		? "upgraded and checked"
		: recovered
			? `failed (${failed?.reason}), earlier Nod restored`
			: undone
				? "stopped before the new Nod started, earlier Nod kept"
				: "unfinished, run it again";
	return [
		`${started.canary ? "Canary" : "Installation"}: ${started.folder}`,
		`  From:                ${started.from}`,
		`  To:                  ${started.to}`,
		`  Started:             ${when(started.stoppingAtMs)}`,
		`  Result:              ${outcome}`,
		...(migration ? [`  Last backup:         ${migration.archive}`] : []),
		...(verified
			? [`  Database changed:    ${verified.migrated ? "yes" : "no"}`]
			: []),
		...(recovered ? [`  Runs from:           ${started.recoveryFolder}`] : []),
		...(downtimeMs === undefined
			? []
			: [`  Nod was unavailable: at most ${seconds(downtimeMs)}`]),
		...(checked && migration
			? [
					`  Messages:            ${checked.messages}, history unchanged`,
					`  Workspace files:     ${checked.files}, contents ${kept(checked.filesSha256 === migration.before.filesSha256)}`,
					`  Saved credentials:   ${checked.credentials}, ${checked.sealedValues} protected values opened`,
					`  Channels:            ${checked.channels}, ${checked.channelsOn} on`,
					`  Access token:        ${recovered ? "renewed, sign in again" : "unchanged"}`,
					"  Running Nod servers: 1",
				]
			: []),
	];
}

export function describeUpgrades({ attempts, prepared }: UpgradeReport) {
	return [
		prepared
			? `Prepared: Nod ${prepared.revision}, valid until ${when(prepared.validUntilMs)}`
			: "Prepared: nothing",
		...attempts.flatMap(describeAttempt),
	].join("\n");
}

function count(name: string, value: string, most: number) {
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > most)
		throw new Error(`Give --${name} as a whole number from 1 to ${most}.`);
	return parsed;
}

function absolute(name: string, value: string | undefined) {
	if (!value || !isAbsolute(value))
		throw new Error(`Give --${name} as an absolute path.`);
	return value;
}

async function newPath(name: string, value: string | undefined) {
	const path = absolute(name, value);
	return join(await realpath(dirname(path)), basename(path));
}

export async function readOwnUpgrades(home: string, folder: string) {
	const report = await readUpgradeReport(home);
	const folders = report.attempts.flatMap(({ started }) => [
		started.folder,
		started.recoveryFolder,
	]);
	for (const each of new Set([folder, ...folders]))
		await requireLocalDeploymentOwner(each);
	return report;
}

async function main(args: readonly string[]) {
	const { positionals, values } = parseArgs({
		args: args.filter((arg) => arg !== "--"),
		allowPositionals: true,
		options: {
			home: { type: "string" },
			folder: { type: "string" },
			"recovery-folder": { type: "string" },
			approve: { type: "string" },
			offline: { type: "boolean", default: false },
			"valid-days": { type: "string", default: "7" },
			"wait-minutes": { type: "string", default: "10" },
			"inject-failure": { type: "boolean", default: false },
		},
	});
	const [action, ...rest] = positionals;
	if (
		!action ||
		rest.length ||
		!["canary", "prepare", "run", "report"].includes(action)
	)
		throw new Error(
			"Use: pnpm --silent upgrade <canary|prepare|run|report> --home <absolute HoBo home>",
		);
	const home = await realpath(absolute("home", values.home));
	const recorded = await readOwnUpgrades(home, toolFolder);
	if (action === "report") {
		console.log(describeUpgrades(recorded));
		return;
	}
	if (action === "canary") {
		const folder = await newPath("folder", values.folder);
		if (await present(folder))
			throw new Error("Give --folder as a path that does not exist yet.");
		await withUpgrades(home, Date.now, async (journal) => {
			const { attempts } = await journal.report();
			if (
				attempts.some(({ started }) =>
					[started.folder, started.recoveryFolder].includes(folder),
				)
			)
				throw new Error(
					"An earlier upgrade used this path, and its data may still be here. Give --folder as another path.",
				);
			await copyProject(toolFolder, folder, await pinnedRevisionOf(toolFolder));
			await journal.record({
				type: "nod.UpgradeCanaryCreated",
				data: { project: await projectOf(folder), createdAtMs: Date.now() },
			});
		});
		console.log(
			`Created a canary in ${folder}. Prepare and start it there, and use only made-up data in it.`,
		);
		return;
	}
	if (action === "prepare") {
		const validMs = count("valid-days", values["valid-days"], 30) * day;
		await withUpgrades(home, Date.now, async (journal) => {
			const candidate = await prepareCandidate(home, values.offline);
			const preparedAtMs = Date.now();
			const validUntilMs = preparedAtMs + validMs;
			await journal.record({
				type: "nod.UpgradePrepared",
				data: { ...candidate, preparedAtMs, validUntilMs },
			});
			console.log(
				`Prepared Nod ${candidate.revision}. It is valid until ${when(validUntilMs)}.`,
			);
		});
		return;
	}
	refuseOverrides(Object.keys(process.env));
	const stop = new AbortController();
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
		process.on(signal, () => stop.abort());
	const folder = values.folder ? absolute("folder", values.folder) : toolFolder;
	const outcome = await upgradeNod({
		folder,
		home,
		recoveryFolder: await newPath("recovery-folder", values["recovery-folder"]),
		approve: values.approve,
		injectFailure: values["inject-failure"],
		waitMs: count("wait-minutes", values["wait-minutes"], 1440) * minute,
		signal: stop.signal,
		deployment: localDeployment(home, await approvedModel(home, folder)),
	});
	console.log(describeUpgrades(await readUpgradeReport(home)));
	process.exitCode = outcome === "upgraded" ? 0 : 1;
}

if (import.meta.main) {
	try {
		await main(process.argv.slice(2));
	} catch (error) {
		console.error(
			error instanceof Error ? error.message : "The upgrade failed.",
		);
		if (error instanceof Error && error.cause instanceof Error)
			console.error(error.cause.message);
		process.exitCode = 1;
	}
}
