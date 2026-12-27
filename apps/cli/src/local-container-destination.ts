import { existsSync } from "node:fs";
import { readFile, statfs } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { z } from "zod";
import { checkIsolatingDockerVersion } from "./_generated/cue/localcontainers/parse.js";
import { parseJsonValue } from "./json.js";
import { dockerCommand, inspectVolumes } from "./local-container-engine.js";
import { unknownVolumeOwner } from "./local-container-isolation.js";
import {
	isIsolated,
	type LocalContainerPlan,
	publishedPort,
} from "./local-container-plan.js";
import {
	existingUnsavedData,
	plannedUnsavedData,
} from "./local-container-storage.js";

type Destination = Pick<
	LocalContainerPlan,
	"projectName" | "approval" | "digest" | "plan"
>;
export type DestinationBlocker = {
	readonly id:
		| "unsupported-architecture"
		| "unsupported-engine"
		| "firewall-disabled"
		| "earlier-approval"
		| "unknown-container-owner"
		| "unknown-network-owner"
		| "unknown-volume-owner"
		| "adopted-volume-missing"
		| "adopted-volume-unsupported"
		| "adopted-volume-in-use"
		| "unsaved-data"
		| "port-in-use"
		| "insufficient-disk";
	readonly instruction: string;
};
type PlannedResource = {
	readonly kind: "container" | "network" | "volume";
	readonly name: string;
	readonly action: "create" | "reuse" | "adopt" | "refuse";
};

export type DestinationHost = {
	readonly run: typeof dockerCommand;
	readonly freeDiskMib: (path: string) => Promise<number | undefined>;
	readonly portAvailable: (port: number) => Promise<boolean>;
	readonly firewall: () => Promise<FirewallState>;
	readonly emulates: (architecture: string) => Promise<boolean>;
	readonly workerRunning: () => Promise<boolean>;
};
type FirewallState = "enabled" | "disabled" | "unknown";

const engineInfo = z.object({
	OSType: z.string(),
	Architecture: z.string(),
	DockerRootDir: z.string(),
	ServerVersion: z.string(),
	FirewallBackend: z.object({ Driver: z.string() }).nullish(),
});
const owned = z.object({ name: z.string(), project: z.string().nullish() });
const listedContainer = owned.extend({
	id: z.string(),
	service: z.string(),
	approval: z.string(),
});
const projectLabel = '"project":{{json (.Label "com.docker.compose.project")}}';
const ownedFormat = `{"name":{{json .Name}},${projectLabel}}`;
const containerFormat = `{"id":{{json .ID}},"name":{{json .Names}},"service":{{json (.Label "com.docker.compose.service")}},"approval":{{json (.Label "io.hobo.approval")}},${projectLabel}}`;

const daemonSettings = z.object({ iptables: z.boolean().optional() });

function rows<T>(output: string, schema: z.ZodType<T>) {
	return output
		.split("\n")
		.filter(Boolean)
		.map((row) => schema.parse(parseJsonValue(row)));
}

async function readOptional(path: string) {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return undefined;
		throw error;
	}
}

export async function dockerFirewall(
	paths = {
		pid: "/var/run/docker.pid",
		processes: "/proc",
		settings: "/etc/docker/daemon.json",
	},
): Promise<FirewallState> {
	try {
		const pid = z.coerce
			.number()
			.int()
			.positive()
			.optional()
			.parse((await readOptional(paths.pid))?.trim());
		const args = pid
			? (await readFile(`${paths.processes}/${pid}/cmdline`, "utf8")).split(
					"\0",
				)
			: [];
		const flag = args.filter((arg) => /^--?iptables(?:=|$)/u.test(arg)).at(-1);
		if (flag) return /=(?:0|f|false)$/iu.test(flag) ? "disabled" : "enabled";
		const position = args.findIndex((arg) =>
			/^--?config-file(?:=|$)/u.test(arg),
		);
		const configured = args[position]?.includes("=")
			? args[position]?.split("=", 2)[1]
			: args[position + 1];
		const raw = await readOptional(
			position >= 0 && configured ? configured : paths.settings,
		);
		if (
			raw?.trim() &&
			daemonSettings.parse(parseJsonValue(raw)).iptables === false
		)
			return "disabled";
		return pid ? "enabled" : "unknown";
	} catch {
		return "unknown";
	}
}

function acceptsConnections(port: number) {
	return new Promise<boolean>((resolve) => {
		const socket = connect({ host: "127.0.0.1", port, timeout: 1000 });
		const finish = (accepted: boolean) => {
			socket.destroy();
			resolve(accepted);
		};
		socket.once("connect", () => finish(true));
		socket.once("timeout", () => finish(false));
		socket.once("error", () => finish(false));
	});
}

function bindError(port: number) {
	return new Promise<string | undefined>((resolve) => {
		const server = createServer();
		server.once("error", (error) =>
			resolve("code" in error ? String(error.code) : "unknown"),
		);
		server.listen({ host: "127.0.0.1", port, exclusive: true }, () =>
			server.close(() => resolve(undefined)),
		);
	});
}

export async function loopbackPortAvailable(port: number, bind = bindError) {
	const failure = await bind(port);
	if (failure === "EADDRINUSE") return false;
	return failure === undefined || !(await acceptsConnections(port));
}

const localHost: DestinationHost = {
	run: dockerCommand,
	freeDiskMib: async (path) => {
		try {
			const { bavail, bsize } = await statfs(path);
			return Math.floor((bavail * bsize) / 1024 ** 2);
		} catch {
			return undefined;
		}
	},
	portAvailable: loopbackPortAvailable,
	firewall: dockerFirewall,
	emulates: async (architecture) => {
		const emulator =
			engineArchitectures.find(([, name]) => name === architecture)?.[0] ??
			architecture;
		return existsSync(`/proc/sys/fs/binfmt_misc/qemu-${emulator}`);
	},
	workerRunning: async () => false,
};

const engineArchitectures = [
	["x86_64", "amd64"],
	["aarch64", "arm64"],
] as const;
const nativeCompatibility = new Set(["amd64/386", "arm64/arm"]);

function platformArchitecture(engine: string) {
	return (
		engineArchitectures.find(([machine]) => machine === engine)?.[1] ?? engine
	);
}

type Owned = z.infer<typeof owned>;
type Existing = {
	readonly services: ReadonlySet<string>;
	readonly networks: readonly Owned[];
	readonly volumes: readonly Owned[];
};

function plannedResources(
	{ projectName, approval, plan }: Destination,
	existing: Existing,
): PlannedResource[] {
	const actionFor = (name: string, found: readonly Owned[]) => {
		const entry = found.find((candidate) => candidate.name === name);
		if (!entry) return "create";
		return entry.project === projectName ? "reuse" : "refuse";
	};
	const adopted = new Set(approval.destination?.adoptedVolumes);
	return [
		...Object.keys(plan.services).map(
			(name): PlannedResource => ({
				kind: "container",
				name,
				action: existing.services.has(name) ? "reuse" : "create",
			}),
		),
		...Object.keys(plan.networks).map((key): PlannedResource => {
			const name = `${projectName}_${key}`;
			return {
				kind: "network",
				name,
				action: actionFor(name, existing.networks),
			};
		}),
		...Object.keys(plan.volumes).map((key): PlannedResource => {
			const name = `${projectName}_${key}`;
			return {
				kind: "volume",
				name,
				action: adopted.has(key) ? "adopt" : actionFor(name, existing.volumes),
			};
		}),
	];
}

export async function inspectDestination(
	destination: Destination,
	overrides: Partial<DestinationHost> = {},
) {
	const host = { ...localHost, ...overrides };
	const { projectName, approval, digest, plan } = destination;
	const port = publishedPort(plan);
	const [
		info,
		platforms,
		unsavedByPlan,
		containers,
		networks,
		volumes,
		available,
		firewall,
	] = await Promise.all([
		host
			.run(["info", "--format", "{{json .}}"])
			.then((raw) => engineInfo.parse(parseJsonValue(raw))),
		host.run([
			"image",
			"inspect",
			"--format",
			"{{.Os}}/{{.Architecture}}",
			...Object.values(approval.images).flatMap((id) => id ?? []),
		]),
		plannedUnsavedData(destination, host.run),
		host
			.run(["ps", "--all", "--no-trunc", "--format", containerFormat])
			.then((raw) => rows(raw, listedContainer)),
		host
			.run(["network", "ls", "--format", ownedFormat])
			.then((raw) => rows(raw, owned)),
		inspectVolumes(projectName, host.run),
		host.portAvailable(port),
		host.firewall(),
	]);
	const freeDiskMib = await host.freeDiskMib(info.DockerRootDir);
	const platform = `${info.OSType}/${platformArchitecture(info.Architecture)}`;
	const members = containers.filter(({ project }) => project === projectName);
	const resources = plannedResources(destination, {
		services: new Set(members.map(({ service }) => service)),
		networks,
		volumes,
	});
	const runningWith = async (filter: string) =>
		rows(
			await host.run([
				"ps",
				"--no-trunc",
				"--filter",
				filter,
				"--format",
				containerFormat,
			]),
			listedContainer,
		);
	const planned = (kind: PlannedResource["kind"]) =>
		resources.filter((resource) => resource.kind === kind);
	const blockers: DestinationBlocker[] = [];

	const foreignPlatforms = platforms
		.split("\n")
		.filter((image) => image && image !== platform);
	let unsupported: string | undefined;
	for (const image of foreignPlatforms) {
		const [system, architecture = ""] = image.split("/");
		if (
			system !== info.OSType ||
			(!nativeCompatibility.has(
				`${platformArchitecture(info.Architecture)}/${architecture}`,
			) &&
				!(await host.emulates(architecture)))
		)
			unsupported ??= image;
	}
	if (unsupported)
		blockers.push({
			id: "unsupported-architecture",
			instruction: `Use a ${unsupported} host. Docker Engine here runs ${platform}, but the approved images need ${unsupported}.`,
		});
	if (
		Object.values(plan.networks).some(isIsolated) &&
		!checkIsolatingDockerVersion(info.ServerVersion).ok
	)
		blockers.push({
			id: "unsupported-engine",
			instruction: `Update Docker Engine to version 28 or later. This host runs ${info.ServerVersion || "an unknown version"}, which cannot keep other accounts on this computer away from the private networks.`,
		});
	if (firewall === "disabled")
		blockers.push({
			id: "firewall-disabled",
			instruction:
				'Remove `"iptables": false` or `--iptables=false` from the Docker Engine settings and restart it. Without its firewall rules the private networks are not isolated.',
		});
	const names = new Set(
		Object.values(plan.services).flatMap(({ container_name }) =>
			container_name
				? [container_name.replace(`\${COMPOSE_PROJECT_NAME}`, projectName)]
				: [],
		),
	);
	const foreign = containers.find(
		({ name, project, approval: approvedBy }) =>
			(project === projectName && !approvedBy) ||
			(project !== projectName && names.has(name)),
	);
	if (foreign)
		blockers.push({
			id: "unknown-container-owner",
			instruction: `Review container ${foreign.name}. HoBo did not create it and this Bindle needs its name. Rename or remove it, then run \`hobo up\` again.`,
		});
	const attached = await existingUnsavedData(
		members.map(({ id }) => id),
		host.run,
	);
	for (const { service, path } of attached)
		blockers.push({
			id: "unsaved-data",
			instruction: `Copy any data out of ${path} in service ${service}, then run \`hobo down\` and \`hobo up\`. No volume of the Bindle holds that path, and HoBo does not attach its data again.`,
		});
	const earlier = members.find(
		({ approval: approvedBy }) => approvedBy && approvedBy !== digest,
	);
	if (earlier && !(await host.workerRunning()))
		blockers.push({
			id: "earlier-approval",
			instruction:
				"Run `hobo down`, then `hobo up`. Containers from an earlier approval of this Bindle remain. Stored data is kept.",
		});
	const network = planned("network").find(({ action }) => action === "refuse");
	if (network)
		blockers.push({
			id: "unknown-network-owner",
			instruction: `Review network ${network.name}. HoBo did not create it and this Bindle needs its name. Remove it, then run \`hobo up\` again.`,
		});
	for (const { name, action } of planned("volume")) {
		const existing = volumes.find((volume) => volume.name === name);
		if (action === "adopt" && !existing)
			blockers.push({
				id: "adopted-volume-missing",
				instruction: `Restore volume ${name}, or remove it from the adopted volumes in the approval so that HoBo creates an empty one.`,
			});
		if (action === "adopt" && existing) {
			if (
				existing.driver !== "local" ||
				Object.keys(existing.options ?? {}).length
			)
				blockers.push({
					id: "adopted-volume-unsupported",
					instruction: `Copy the data of volume ${name} into a volume without driver options and give the copy this name. HoBo adopts only volumes in Docker's own storage.`,
				});
			const user = (await runningWith(`volume=${name}`)).find(
				({ project }) => project !== projectName,
			);
			if (user)
				blockers.push({
					id: "adopted-volume-in-use",
					instruction: `Stop container ${user.name}. It still uses the adopted volume ${name}.`,
				});
		}
		if (action === "refuse")
			blockers.push({
				id: "unknown-volume-owner",
				instruction: `${unknownVolumeOwner(name)}.`,
			});
	}
	for (const { service, path, mount } of unsavedByPlan)
		blockers.push({
			id: "unsaved-data",
			instruction: `Mount a new volume at ${mount} in service ${service}, or a tmpfs if it stores nothing there, and approve the Bindle again. No volume of the Bindle holds ${path}, so \`hobo down\` would detach its data. If this service ran before, first copy any data out of its earlier unnamed volume.`,
		});
	if (!available) {
		const [holder] = await runningWith(`publish=${port}`);
		if (holder?.project !== projectName)
			blockers.push({
				id: "port-in-use",
				instruction: `Free port ${port} on 127.0.0.1. ${holder ? `Container ${holder.name}` : "Another program"} is using it. Stop it or use another host for this Bindle.`,
			});
	}
	const required = approval.destination?.minFreeDiskMib ?? 0;
	const storage = planned("volume").map(({ action }) => action);
	const firstInstall =
		!members.length &&
		!storage.includes("reuse") &&
		(!storage.length || storage.includes("create"));
	if (firstInstall && required > 0 && (freeDiskMib ?? 0) < required)
		blockers.push({
			id: "insufficient-disk",
			instruction:
				freeDiskMib === undefined
					? `Make ${info.DockerRootDir} readable to this account so that HoBo can check its free space. This Bindle needs ${required} MiB.`
					: `Free ${required - freeDiskMib} MiB more under ${info.DockerRootDir}. This Bindle needs ${required} MiB and ${freeDiskMib} MiB is available.`,
		});
	return {
		inventory: {
			platform,
			engineVersion: info.ServerVersion,
			freeDiskMib,
			port: { number: port, available },
			firewall: { state: firewall, backend: info.FirewallBackend?.Driver },
			outboundNetworks: Object.entries(plan.networks)
				.filter(([, network]) => !isIsolated(network))
				.map(([key]) => `${projectName}_${key}`),
		},
		plan: { projectName, resources, blockers },
	};
}

export type DeployedResource = Pick<PlannedResource, "kind" | "name"> & {
	readonly origin: "created" | "adopted";
};

export function deployedResources(
	destination: Destination,
): DeployedResource[] {
	return plannedResources(destination, {
		services: new Set(),
		networks: [],
		volumes: [],
	}).map(({ kind, name, action }) => ({
		kind,
		name,
		origin: action === "adopt" ? "adopted" : "created",
	}));
}
