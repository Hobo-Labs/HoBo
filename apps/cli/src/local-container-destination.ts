import { readFile, statfs } from "node:fs/promises";
import { createServer } from "node:net";
import { z } from "zod";
import { parseJsonValue } from "./json.js";
import { dockerCommand } from "./local-container-engine.js";
import { unknownVolumeOwner } from "./local-container-isolation.js";
import {
	type LocalContainerPlan,
	publishedPort,
} from "./local-container-plan.js";

type Destination = Pick<
	LocalContainerPlan,
	"projectName" | "approval" | "plan"
>;
export type DestinationBlocker = {
	readonly id:
		| "unsupported-architecture"
		| "firewall-disabled"
		| "unknown-container-owner"
		| "unknown-network-owner"
		| "unknown-volume-owner"
		| "adopted-volume-missing"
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
	readonly firewallDisabled: () => Promise<boolean>;
};

const engineInfo = z.object({
	OSType: z.string(),
	Architecture: z.string(),
	DockerRootDir: z.string(),
	ServerVersion: z.string(),
	FirewallBackend: z.object({ Driver: z.string() }).nullish(),
});
const owned = z.object({ name: z.string(), project: z.string() });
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

export async function dockerFirewallDisabled(
	paths = {
		pid: "/var/run/docker.pid",
		processes: "/proc",
		settings: "/etc/docker/daemon.json",
	},
) {
	const read = (path: string) => readFile(path, "utf8").catch(() => "");
	const pid = (await read(paths.pid)).trim();
	const args = /^[1-9][0-9]*$/u.test(pid)
		? (await read(`${paths.processes}/${pid}/cmdline`)).split("\0")
		: [];
	const flag = args.filter((arg) => /^--?iptables(?:=|$)/u.test(arg)).at(-1);
	if (flag) return /=(?:0|f|false)$/iu.test(flag);
	const position = args.findIndex((arg) => /^--?config-file(?:=|$)/u.test(arg));
	const configured = args[position]?.includes("=")
		? args[position]?.split("=", 2)[1]
		: args[position + 1];
	const raw = await read(
		position >= 0 && configured ? configured : paths.settings,
	);
	if (!raw.trim()) return false;
	try {
		return daemonSettings.parse(parseJsonValue(raw)).iptables === false;
	} catch {
		return false;
	}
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
	portAvailable: (port) =>
		new Promise((resolve) => {
			const server = createServer();
			server.once("error", (error) =>
				resolve(!("code" in error && error.code === "EADDRINUSE")),
			);
			server.listen({ host: "127.0.0.1", port, exclusive: true }, () =>
				server.close(() => resolve(true)),
			);
		}),
	firewallDisabled: dockerFirewallDisabled,
};

function platformArchitecture(engine: string) {
	return (
		new Map([
			["x86_64", "amd64"],
			["aarch64", "arm64"],
		]).get(engine) ?? engine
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
	const { projectName, approval, plan } = destination;
	const port = publishedPort(plan);
	const [info, platforms, containers, networks, volumes, available, disabled] =
		await Promise.all([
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
			host
				.run(["ps", "--all", "--no-trunc", "--format", containerFormat])
				.then((raw) => rows(raw, listedContainer)),
			host
				.run(["network", "ls", "--format", ownedFormat])
				.then((raw) => rows(raw, owned)),
			host
				.run(["volume", "ls", "--format", ownedFormat])
				.then((raw) => rows(raw, owned)),
			host.portAvailable(port),
			host.firewallDisabled(),
		]);
	const freeDiskMib = await host.freeDiskMib(info.DockerRootDir);
	const platform = `${info.OSType}/${platformArchitecture(info.Architecture)}`;
	const members = containers.filter(({ project }) => project === projectName);
	const resources = plannedResources(destination, {
		services: new Set(members.map(({ service }) => service)),
		networks,
		volumes,
	});
	const planned = (kind: PlannedResource["kind"]) =>
		resources.filter((resource) => resource.kind === kind);
	const blockers: DestinationBlocker[] = [];

	const unsupported = platforms
		.split("\n")
		.find((image) => image && image !== platform);
	if (unsupported)
		blockers.push({
			id: "unsupported-architecture",
			instruction: `Use a ${unsupported} host. Docker Engine here runs ${platform}, but the approved images need ${unsupported}.`,
		});
	if (disabled)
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
	const network = planned("network").find(({ action }) => action === "refuse");
	if (network)
		blockers.push({
			id: "unknown-network-owner",
			instruction: `Review network ${network.name}. HoBo did not create it and this Bindle needs its name. Remove it, then run \`hobo up\` again.`,
		});
	for (const { name, action } of planned("volume")) {
		if (
			action === "adopt" &&
			!volumes.some((existing) => existing.name === name)
		)
			blockers.push({
				id: "adopted-volume-missing",
				instruction: `Restore volume ${name}, or remove it from the adopted volumes in the approval so that HoBo creates an empty one.`,
			});
		if (action === "refuse")
			blockers.push({
				id: "unknown-volume-owner",
				instruction: `${unknownVolumeOwner(name)}.`,
			});
	}
	if (!available) {
		const [holder] = rows(
			await host.run([
				"ps",
				"--no-trunc",
				"--filter",
				`publish=${port}`,
				"--format",
				containerFormat,
			]),
			listedContainer,
		);
		if (holder?.project !== projectName)
			blockers.push({
				id: "port-in-use",
				instruction: `Free port ${port} on 127.0.0.1. ${holder ? `Container ${holder.name}` : "Another program"} is using it. Stop it or use another host for this Bindle.`,
			});
	}
	const required = approval.destination?.minFreeDiskMib ?? 0;
	const firstInstall =
		!members.length &&
		planned("volume").every(({ action }) => action === "create");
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
			firewall: disabled
				? "disabled"
				: (info.FirewallBackend?.Driver ?? "unknown"),
			outboundNetworks: Object.entries(plan.networks)
				.filter(([, { internal }]) => !internal)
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
