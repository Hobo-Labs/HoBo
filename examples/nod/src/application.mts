import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
	copyFile,
	mkdtemp,
	realpath,
	rm,
	stat,
	statfs,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual, promisify } from "node:util";
import "@hobo/data-node-sqlite/install";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonValue,
	parseJsonValue,
} from "@hobo/core/json";
import type { ApplicationObservation } from "@hobo/management/operations";
import {
	createRuntimeLocalEventStore,
	defaultDbPath,
} from "@hobo/runtime-local";
import nod from "./bindle.ts";
import { revision } from "./images.ts";
import { nodPort, ready } from "./ingress.mts";
import { servedAddress } from "./public-address.mts";
import { type AddressCheck, checkAddress, failed } from "./public-check.mts";

type Service = ApplicationObservation["services"][number];
type Container = Readonly<{
	Service: string;
	State: string;
	Health: string;
	Labels: string;
}>;

export { localInstallation } from "./installation.mts";

const mebibyte = 1024 * 1024;
const modelRecovery =
	"Nod cannot reply until its local model recovers. Plan a retry of this revision.";
const recoveries = new Map([
	[
		"browser",
		"Browser tasks cannot run until this service recovers. Plan a retry of this revision.",
	],
	[
		"postgres",
		"Stop using Nod until its database recovers. Keep the data volume and plan a retry of this revision.",
	],
	["inference", modelRecovery],
	["model-api", modelRecovery],
]);

function container(row: JsonValue): Container {
	if (isJsonObject(row)) {
		const { Health, Labels, Service, State } = row;
		if (
			isJsonString(Service) &&
			isJsonString(State) &&
			isJsonString(Health) &&
			isJsonString(Labels)
		)
			return { Service, State, Health, Labels };
	}
	throw new Error("Docker Compose returned an unreadable container list.");
}

export function parseContainers(output: string): readonly Container[] {
	const text = output.trim();
	const rows = (text.startsWith("[") ? [text] : text.split("\n"))
		.filter(Boolean)
		.map((line) => parseJsonValue(line));
	return rows.flatMap((row) => (isJsonArray(row) ? row : [row])).map(container);
}

export async function readContainers(project: string, signal: AbortSignal) {
	const { stdout } = await promisify(execFile)(
		"docker",
		[
			"--host",
			"unix:///var/run/docker.sock",
			"compose",
			"--project-name",
			project,
			"ps",
			"--all",
			"--format",
			"json",
		],
		{ signal },
	);
	return parseContainers(stdout);
}

function stateOf(found: Container | undefined): Service["state"] {
	switch (found?.State) {
		case "running":
			return found.Health === "healthy" ||
				found.Health === "starting" ||
				found.Health === "unhealthy"
				? found.Health
				: "unknown";
		case "created":
			return "starting";
		case "restarting":
			return "unhealthy";
		case "exited":
		case "paused":
		case "dead":
			return "stopped";
		default:
			return "unknown";
	}
}

function installOf(
	services: readonly Service[],
	revisionRunning: string | undefined,
): ApplicationObservation["install"] {
	if (services.every(({ state }) => state === "stopped")) return "stopped";
	if (
		revisionRunning === undefined ||
		services.some(({ state }) => state === "unknown")
	)
		return "unknown";
	return "complete";
}

function addressEvidence(seen: AddressCheck) {
	if (seen.ready)
		return { reachability: "reachable", tls: "valid", problems: [] } as const;
	const { cause, reason } = seen;
	const problem: Service = {
		name: "public-address",
		state: "unhealthy",
		dependsOn: [],
		recovery: reason,
	};
	return {
		reachability:
			cause === "owner" || cause === "origin"
				? "unexpected-response"
				: "unreachable",
		tls: cause === "certificate" ? "failed" : "unknown",
		problems: [problem],
	} as const;
}

async function diskAt(path: string) {
	const { bavail, bfree, blocks, bsize } = await statfs(path);
	const used = (blocks - bfree) * bsize;
	const totalMiB = Math.floor((used + bavail * bsize) / mebibyte);
	return totalMiB < 1
		? undefined
		: { usedMiB: Math.ceil(used / mebibyte), totalMiB };
}

type BackupResult = Pick<
	ApplicationObservation,
	"backup" | "backupCompletedAtMs" | "backupVerifiedAtMs"
>;

async function readBackupResult(hoboHome: string): Promise<BackupResult> {
	const project = await realpath(new URL("..", import.meta.url));
	const id = createHash("sha256").update(project).digest("hex");
	const dataDir = join(
		await realpath(hoboHome),
		...["backups", "nod", id, "journal"],
	);
	if (!existsSync(defaultDbPath(dataDir))) return {};
	const copy = await mkdtemp(join(tmpdir(), "nod-backup-result-"));
	try {
		await copyJournal(defaultDbPath(dataDir), defaultDbPath(copy));
		return await foldBackupResult(copy);
	} finally {
		await rm(copy, { recursive: true, force: true });
	}
}

async function copyJournal(source: string, target: string) {
	const files = ["", "-wal"];
	const state = () =>
		Promise.all(
			files.map((suffix) =>
				stat(source + suffix).then(
					({ ino, size, ctimeMs }) => `${ino}-${size}-${ctimeMs}`,
					() => undefined,
				),
			),
		);
	for (let attempt = 0; attempt < 5; attempt++) {
		const before = await state();
		await Promise.all(
			files.map(async (suffix, index) => {
				await rm(target + suffix, { force: true });
				if (before[index])
					await copyFile(source + suffix, target + suffix).catch((error) => {
						if (error.code !== "ENOENT") throw error;
					});
			}),
		);
		if (isDeepStrictEqual(before, await state())) return;
		await sleep(50);
	}
	throw new Error("The backup journal kept changing.");
}

async function foldBackupResult(dataDir: string): Promise<BackupResult> {
	const store = createRuntimeLocalEventStore({ dataDir });
	try {
		let result: BackupResult = {};
		for await (const { data, type } of store.read("nod-backups")) {
			if (!isJsonObject(data)) continue;
			const { completedAtMs, verifiedAtMs } = data;
			if (type === "nod.BackupFailed") result = { ...result, backup: "failed" };
			if (type === "nod.BackupCompleted" && isJsonNumber(completedAtMs))
				result = {
					...result,
					backup: "completed",
					backupCompletedAtMs: completedAtMs,
				};
			if (type === "nod.BackupRestoreVerified" && isJsonNumber(verifiedAtMs))
				result = { ...result, backupVerifiedAtMs: verifiedAtMs };
		}
		return result;
	} finally {
		store.close();
	}
}

export function localNodObserver({
	hoboHome,
	confirmedByOwner = false,
	containers,
	dataPath,
	port = nodPort,
	checkPublic = checkAddress,
	projectDir,
	scope,
}: {
	readonly scope: ApplicationObservation["scope"];
	readonly containers: (signal: AbortSignal) => Promise<readonly Container[]>;
	readonly dataPath?: string;
	readonly hoboHome?: string;
	readonly confirmedByOwner?: boolean;
	readonly port?: number;
	readonly checkPublic?: typeof checkAddress;
	readonly projectDir?: string;
}) {
	return {
		clock: { now: () => new Date().toISOString() },
		async observe(signal: AbortSignal): Promise<ApplicationObservation> {
			const observedAtMs = Date.now();
			const { address, unread } = await (hoboHome
				? servedAddress(hoboHome, projectDir)
				: Promise.resolve(undefined)
			).then(
				(address) => ({ address, unread: undefined }),
				(error) => ({
					address: undefined,
					unread: failed(
						"origin",
						error instanceof Error ? error.message : String(error),
					),
				}),
			);
			const origin = address && `https://${address.host}`;
			const [challenge, open, found, disk, backup] = await Promise.all([
				ready(port, origin).catch(() => undefined),
				address ? checkPublic(address, { signal, waitMs: 3500 }) : unread,
				containers(signal).catch(() => undefined),
				dataPath ? diskAt(dataPath).catch(() => undefined) : undefined,
				hoboHome
					? readBackupResult(hoboHome).catch(() => undefined)
					: undefined,
			]);
			const removed = found?.length === 0 && challenge === undefined;
			const server = found?.find(({ Service }) => Service === "server");
			const running =
				/(?:^|,)org\.opencontainers\.image\.revision=([a-f0-9]{40})(?:,|$)/u.exec(
					server?.Labels ?? "",
				)?.[1];
			const services = Object.keys(nod.resources).map((name): Service => {
				const service: Service = {
					name,
					state: removed
						? "stopped"
						: stateOf(found?.find(({ Service }) => Service === name)),
					dependsOn: nod.edges
						.filter(({ from }) => from === name)
						.map(({ to }) => to),
				};
				const recovery = recoveries.get(name);
				return recovery ? { ...service, recovery } : service;
			});
			const access = open && addressEvidence(open);
			const observation: ApplicationObservation = {
				scope,
				name: "Nod",
				revision: running ?? revision,
				evidenceRef: `nod-local-${observedAtMs}`,
				observedAtMs,
				install: installOf(services, running),
				reachability:
					challenge === undefined
						? "unreachable"
						: challenge
							? (access?.reachability ?? "reachable")
							: "unexpected-response",
				ownerAccess: confirmedByOwner ? "confirmed" : "unknown",
				model: confirmedByOwner ? "owner-confirmed" : "unknown",
				tls: access?.tls ?? "loopback-only",
				address: origin ?? `http://127.0.0.1:${port}`,
				services: [...services, ...(removed ? [] : (access?.problems ?? []))],
				logs: [],
				guides: [
					{
						label: "Nod guide, including how to back up",
						url: "https://github.com/Hobo-Labs/HoBo/blob/main/examples/nod/README.md",
					},
				],
				...backup,
			};
			return disk ? { ...observation, disk } : observation;
		},
	};
}

export function localObserver({
	project,
	...input
}: Omit<Parameters<typeof localNodObserver>[0], "containers"> & {
	readonly project: string;
}) {
	return localNodObserver({
		...input,
		containers: (signal) => readContainers(project, signal),
	});
}
