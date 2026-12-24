import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { parseJsonValue } from "@hobo/core/json";

import {
	type BackupItemName,
	type BackupManifest,
	type Bytes,
	backupItems,
	completeMarker,
	vaultKeyFingerprint,
} from "./backup-archive.mts";
import {
	asBackupFailure,
	BackupFailure,
	stoppable,
} from "./backup-failure.mts";
import type { BackupHost } from "./backup-host.mts";
import {
	type Installation,
	type InstallationSecrets,
	inspectInstallation,
	restoreServices,
	type Service,
} from "./backup-installation.mts";
import type { BackupJournal } from "./backup-journal.mts";
import { availableBytes } from "./host.mts";
import { summarizeMoveProbes } from "./move-evidence.mts";

const errorBytes = 65_536;
const spareBytes = 64 * 1024 * 1024;
const probeMs = 250;
const pollMs = 2000;
const unfinishedWork =
	"SELECT count(*) FROM turns WHERE status = 'running' OR (status = 'queued' AND (start_after IS NULL OR start_after <= now()))";
const absent = "kept-out-of-this-file";

export interface CaptureInput {
	readonly host: BackupHost;
	readonly approved: () => Promise<Installation>;
	readonly composePath: string;

	readonly revision: string;
	readonly script: string;
	readonly helperImage: string;
	readonly work: string;
	readonly journal: BackupJournal;
	readonly exclusive: <T>(operation: () => Promise<T>) => Promise<T>;
	readonly reachable: () => Promise<boolean>;
	readonly onPause: () => void;
	readonly waitMs: number;
	readonly now: () => number;
	readonly signal: AbortSignal;
	readonly free: ((path: string) => Promise<number>) | undefined;
}

const pidPath = (work: string) => join(work, "running.pid");

export async function clearWork(host: BackupHost, work: string) {
	const pid = Number(await readFile(pidPath(work), "utf8").catch(() => ""));
	if (pid && (await host.commandLine(pid)).includes(work))
		throw new BackupFailure(
			"busy",
			"An earlier backup or restore is still finishing. Wait a minute, then retry.",
		);
	await rm(work, { recursive: true, force: true });
	await mkdir(work, { mode: 0o700 });
}

async function requireSpace(
	{ host, work, helperImage, signal, free = availableBytes }: CaptureInput,
	volumes: readonly string[],
) {
	const output = await host.measure(
		[
			"run",
			"--rm",
			"--network",
			"none",
			"--read-only",
			"--cap-drop",
			"ALL",
			"--cap-add",
			"DAC_OVERRIDE",
			"--security-opt",
			"no-new-privileges:true",
			...volumes.flatMap((volume, index) => [
				"--mount",
				`type=volume,src=${volume},dst=/data/${index},readonly`,
			]),
			"--entrypoint",
			"sh",
			helperImage,
			"-c",
			"du -sk /data || true",
		],
		signal,
	);
	const kibibytes = Number(/^(\d+)\t\/data$/u.exec(output)?.[1]);
	if (!Number.isSafeInteger(kibibytes))
		throw new BackupFailure(
			"capture",
			"HoBo could not measure Nod’s data. Nod was not paused. Check that Docker is healthy, then back up again.",
		);
	const needed = 2 * kibibytes * 1024 + spareBytes;
	const available = await free(work);
	if (!(available >= needed))
		throw new BackupFailure(
			"disk-full",
			`A backup needs up to ${Math.ceil(needed / 1e6)} MB of free disk and ${Math.floor(available / 1e6)} MB is free. Nod was not paused. Free some space, then back up again.`,
		);
}

async function isIdle(
	{ host }: CaptureInput,
	{ containers, running }: Awaited<ReturnType<typeof inspectInstallation>>,
) {
	if (!running.includes("server")) return true;
	const postgres = containers.find(({ service }) => service === "postgres");
	const count = await host.docker(
		"exec",
		postgres?.id ?? "",
		"psql",
		"-U",
		"nod",
		"-d",
		"nod",
		"-Atc",
		unfinishedWork,
	);
	return count === "0";
}

async function watchDowntime(reachable: () => Promise<boolean>) {
	const samples: string[] = [];
	const finished = new AbortController();
	const sample = async () => {
		const at = Math.round(performance.now());
		const up = await reachable().catch(() => false);
		samples.push(`${at},${up ? "reachable" : "unreachable"}`);
	};
	await sample();
	const watching = (async () => {
		for (;;) {
			await sleep(probeMs, undefined, { signal: finished.signal }).catch(
				() => undefined,
			);
			if (finished.signal.aborted) return;
			await sample();
		}
	})();
	return async () => {
		finished.abort();
		await watching;
		await sleep(2);
		await sample();
		const summary = summarizeMoveProbes(samples.join("\n"));
		return "downtimeUpperMs" in summary
			? (summary.downtimeUpperMs ?? null)
			: null;
	};
}

const withoutDependencies = (compose: string) =>
	JSON.stringify(parseJsonValue(compose), (name, value) =>
		name === "depends_on" ? undefined : value,
	);

export const placeholderSettings = (projectName: string) =>
	[
		`COMPOSE_PROJECT_NAME=${projectName}`,
		`NOD_AUTH_TOKEN=${absent}`,
		`NOD_VAULT_KEY=${absent}`,
		`NOD_POSTGRES_PASSWORD=${absent}`,
		"MODEL_PATH=/dev/null",
		"",
	].join("\n");

export async function runNodScript(
	{
		composePath,
		host,
		revision,
		script,
		signal,
		work,
	}: Pick<
		CaptureInput,
		"composePath" | "host" | "revision" | "script" | "signal" | "work"
	>,
	args: readonly string[],
	settings?: string,
) {
	const installation = join(work, "installation");
	await mkdir(installation, { mode: 0o700 });
	const path = join(installation, "nod.sh");
	await copyFile(script, path);
	await writeFile(
		join(installation, "compose.yaml"),
		withoutDependencies(await readFile(composePath, "utf8")),
	);
	await writeFile(join(installation, "source-revision"), `${revision}\n`);
	if (settings !== undefined)
		await writeFile(join(installation, ".env"), settings, { mode: 0o600 });
	signal.throwIfAborted();
	const errorsTo = join(work, "errors");
	const stop = new AbortController();
	const { pid, finished } = await host.script(
		[path, ...args],
		errorsTo,
		AbortSignal.any([signal, stop.signal]),
	);
	try {
		if (pid) await writeFile(pidPath(work), String(pid));
	} catch (error) {
		stop.abort();
		await finished;
		throw error;
	}
	return (await finished) === 0
		? undefined
		: (await readFile(errorsTo, "utf8")).slice(-errorBytes);
}

async function runBackupScript(
	input: CaptureInput,
	projectName: string,
	staged: string,
) {
	const errors = await runNodScript(
		input,
		[staged],
		placeholderSettings(projectName),
	);
	if (errors === undefined) return;
	if (/no space left|quota exceeded/iu.test(errors))
		throw new BackupFailure(
			"disk-full",
			"The disk filled up during the backup. Earlier backups were kept. Free some space, then back up again.",
		);
	throw new BackupFailure(
		"capture",
		"Nod’s own backup command did not finish. Earlier backups were kept. Check that Docker is healthy, then back up again.",
	);
}

async function pauseAndCopy(
	input: CaptureInput,
	projectName: string,
	{
		healthy,
		running,
	}: {
		readonly healthy: readonly Service[];
		readonly running: readonly Service[];
	},
	staged: string,
) {
	const { host, journal, now, reachable, signal } = input;
	const observed = running.includes("ingress") && running.includes("server");
	const capturedAtMs = now();
	await journal.record({
		type: "nod.BackupStarted",
		data: { startedAtMs: capturedAtMs, runningServices: [...running] },
	});
	input.onPause();
	const measure = observed ? await watchDowntime(reachable) : async () => null;
	const outcome = await runBackupScript(input, projectName, staged).then(
		() => undefined,
		(error) =>
			asBackupFailure(
				error instanceof Error ? error : undefined,
				signal.aborted,
			),
	);
	let downtimeMs: number | null = null;
	try {
		await restoreServices(host, projectName, running, { healthy });
	} finally {
		downtimeMs = await measure();
		await rm(pidPath(input.work), { force: true });
	}
	if (outcome) await rm(staged, { recursive: true, force: true });
	try {
		await journal.record({
			type: "nod.BackupServicesRestored",
			data: { restoredAtMs: now() },
		});
	} catch (error) {
		throw outcome ?? error;
	}
	if (outcome) throw outcome;
	return { capturedAtMs, downtimeMs };
}

function environmentFile(
	{ environment, projectName }: Installation,
	secrets: InstallationSecrets,
) {
	const kept = ["PORT", "NOD_PUBLIC_URL", "NOD_ANALYTICS_ENABLED"].flatMap(
		(name) => {
			const value = environment[name];
			return value ? [[name, value]] : [];
		},
	);
	return Buffer.from(
		[["COMPOSE_PROJECT_NAME", projectName], ...kept, ...Object.entries(secrets)]
			.map(([name, value]) => `${name}=${value}\n`)
			.join(""),
	);
}

async function measureItem(source: Bytes) {
	const hash = createHash("sha256");
	let bytes = 0;
	for await (const part of source) {
		hash.update(part);
		bytes += part.length;
	}
	return { bytes, sha256: `sha256:${hash.digest("hex")}` };
}

export async function captureInstallation(input: CaptureInput) {
	const { approved, host, now, signal, waitMs, work } = input;
	const staged = join(work, "staged");
	await input.exclusive(async () => {
		const { containers } = await inspectInstallation(host, await approved());
		await requireSpace(input, [
			...new Set(containers.flatMap(({ volumes }) => volumes)),
		]);
	});
	const deadline = now() + waitMs;
	async function whenIdle() {
		for (;;) {
			const paused = await input.exclusive(async () => {
				const installation = await approved();
				const state = await inspectInstallation(host, installation);
				if (!(await isIdle(input, state))) return undefined;
				return {
					...state,
					installation,
					...(await pauseAndCopy(
						input,
						installation.projectName,
						state,
						staged,
					)),
				};
			});
			if (paused) return paused;
			if (now() >= deadline)
				throw new BackupFailure(
					"busy",
					"Nod is still working on a reply or task. Nod was not paused. Back up again later, or allow more time with --wait-minutes.",
				);
			await sleep(pollMs, undefined, { signal });
		}
	}
	const { capturedAtMs, downtimeMs, images, installation, running, secrets } =
		await whenIdle();
	signal.throwIfAborted();
	const environment = environmentFile(installation, secrets);
	async function* environmentBytes() {
		yield environment;
	}
	const read = (name: BackupItemName): Bytes =>
		name === ".env"
			? environmentBytes()
			: stoppable(createReadStream(join(staged, name)), signal);
	const marker = await readFile(join(staged, "complete"), "utf8").catch(
		() => "",
	);
	if (marker !== completeMarker)
		throw new BackupFailure(
			"capture",
			"Nod’s own backup command did not mark its copy as complete. Earlier backups were kept.",
		);
	const items = Object.fromEntries(
		await Promise.all(
			backupItems.map(async (name) => [name, await measureItem(read(name))]),
		),
	);
	const manifest: BackupManifest = {
		capturedAtMs,
		revision: input.revision,
		architecture: "amd64",
		images,
		project: installation.projectName,
		composeSha256: `sha256:${installation.composeSha256}`,
		vaultKeyFingerprint: vaultKeyFingerprint(secrets.NOD_VAULT_KEY),
		runningServices: running,
		items,
	};
	return { manifest, read, capturedAtMs, downtimeMs };
}
