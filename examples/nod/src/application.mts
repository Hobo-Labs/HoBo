import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import { promisify } from "node:util";
import {
	isJsonArray,
	isJsonObject,
	isJsonString,
	type JsonValue,
	parseJsonValue,
} from "@hobo/core/json";
import type { ApplicationObservation } from "@hobo/management/operations";
import nod from "./bindle.ts";
import { revision } from "./images.ts";
import { nodPort, ready } from "./ingress.mts";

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

async function diskAt(path: string) {
	const { bavail, bfree, blocks, bsize } = await statfs(path);
	const used = (blocks - bfree) * bsize;
	const totalMiB = Math.floor((used + bavail * bsize) / mebibyte);
	return totalMiB < 1
		? undefined
		: { usedMiB: Math.ceil(used / mebibyte), totalMiB };
}

export function localNodObserver({
	confirmedByOwner = false,
	containers,
	dataPath,
	port = nodPort,
	scope,
}: {
	readonly scope: ApplicationObservation["scope"];
	readonly containers: (signal: AbortSignal) => Promise<readonly Container[]>;
	readonly dataPath?: string;
	readonly confirmedByOwner?: boolean;
	readonly port?: number;
}) {
	return {
		clock: { now: () => new Date().toISOString() },
		async observe(signal: AbortSignal): Promise<ApplicationObservation> {
			const observedAtMs = Date.now();
			const [challenge, found, disk] = await Promise.all([
				ready(port).catch(() => undefined),
				containers(signal).catch(() => undefined),
				dataPath ? diskAt(dataPath).catch(() => undefined) : undefined,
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
							? "reachable"
							: "unexpected-response",
				ownerAccess: confirmedByOwner ? "confirmed" : "unknown",
				model: confirmedByOwner ? "owner-confirmed" : "unknown",
				tls: "loopback-only",
				address: `http://127.0.0.1:${port}`,
				services,
				logs: [],
				guides: [
					{
						label: "Nod local guide",
						url: "https://github.com/Hobo-Labs/HoBo/blob/main/examples/nod/README.md",
					},
				],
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
