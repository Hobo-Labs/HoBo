import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import { promisify } from "node:util";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonValue,
	parseJsonValue,
} from "@hobo/core/json";
import type { ApplicationObservation } from "@hobo/management/operations";
import nod from "./bindle.ts";
import { revision } from "./images.ts";
import { nodPort, ready } from "./ingress.mts";
import { backupPlace, readJournalCopy } from "./journal-copy.mts";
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
export { localRetained } from "./kept.mts";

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
	const { journal } = await backupPlace(hoboHome);
	let result: BackupResult = {};
	for (const { data, type } of await readJournalCopy(journal, "nod-backups")) {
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
