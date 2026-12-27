import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { isIsolated, type LocalContainerPlan } from "./local-container-plan.js";

const names = z.array(z.string()).nullish();
const grants = z.array(z.object({})).nullish();
const ports = z
	.record(
		z.string(),
		z.array(z.object({ HostIp: z.string(), HostPort: z.string() })).nullable(),
	)
	.nullish();

export const containerIsolation = z.object({
	host: z.object({
		Privileged: z.boolean(),
		PublishAllPorts: z.boolean(),
		ReadonlyRootfs: z.boolean(),
		NetworkMode: z.string(),
		PidMode: z.string(),
		IpcMode: z.string(),
		UTSMode: z.string(),
		UsernsMode: z.string(),
		CgroupnsMode: z.string(),
		GroupAdd: names,
		CapAdd: names,
		CapDrop: names,
		SecurityOpt: names,
		Devices: grants,
		DeviceRequests: grants,
		DeviceCgroupRules: names,
		PortBindings: ports,
		VolumesFrom: names,
		Sysctls: z.record(z.string(), z.string()).nullish(),
		MaskedPaths: names,
		ReadonlyPaths: names,
	}),
	networking: z.object({
		Ports: ports,
		Networks: z
			.record(z.string(), z.object({ NetworkID: z.string() }))
			.nullish(),
	}),
	mounts: z
		.array(
			z.object({
				Type: z.string(),
				Name: z.string().optional(),
				Source: z.string().optional(),
				Destination: z.string(),
				Driver: z.string().optional(),
				RW: z.boolean(),
			}),
		)
		.nullish(),
	user: z.string(),
});
export const isolationFormat =
	'"isolation":{"host":{{json .HostConfig}},"networking":{{json .NetworkSettings}},"mounts":{{json .Mounts}},"user":{{json .Config.User}}}';

export const projectNetwork = z.object({
	id: z.string(),
	name: z.string(),
	driver: z.string(),
	internal: z.boolean(),
	project: z.string().nullish(),
	options: z.record(z.string(), z.string()).nullish(),
	peers: z.record(z.string(), z.object({ Name: z.string() })).nullish(),
});
export type ProjectNetwork = z.infer<typeof projectNetwork>;
export const networkFormat =
	'{"id":{{json .Id}},"name":{{json .Name}},"driver":{{json .Driver}},"internal":{{json .Internal}},"project":{{json (index .Labels "com.docker.compose.project")}},"options":{{json .Options}},"peers":{{json .Containers}}}';

export const projectVolume = z.object({
	name: z.string(),
	driver: z.string(),
	project: z.string().nullish(),
	options: z.record(z.string(), z.string()).nullish(),
});
export type ProjectVolume = z.infer<typeof projectVolume>;
export const volumeFormat =
	'{"name":{{json .Name}},"driver":{{json .Driver}},"project":{{json (index .Labels "com.docker.compose.project")}},"options":{{json .Options}}}';

export function unknownVolumeOwner(name: string) {
	return `Review volume ${name}. HoBo did not create it. Approve it as an adopted volume to keep using its data, or copy its data elsewhere and remove it`;
}

export const approvedImage = z.object({
	id: z.string(),
	config: z.object({
		User: z.string().default(""),
		Volumes: z.record(z.string(), z.object({})).nullish(),
	}),
});
type ApprovedImage = z.infer<typeof approvedImage>;
export const imageFormat = '{"id":{{json .Id}},"config":{{json .Config}}}';

export const runningContainer = z.object({
	id: z.string(),
	name: z.string(),
	modes: z.array(z.string()),
	mounts: z.array(z.object({ Name: z.string().optional() })).nullish(),
});
export const runningFormat =
	'{"id":{{json .Id}},"name":{{json .Name}},"modes":[{{json .HostConfig.NetworkMode}},{{json .HostConfig.PidMode}},{{json .HostConfig.IpcMode}}],"mounts":{{json .Mounts}}}';

export type ContainerDrift = {
	readonly reason: string;
	readonly commands: readonly string[];
};
export const recreateCommands = ["hobo down", "hobo up"];
export function recoverySteps(commands: readonly string[]) {
	return commands.map((command) => `Run \`${command}\``);
}

export type IsolatedContainer = {
	readonly id: string;
	readonly name: string;
	readonly image: string;
	readonly state: { readonly Status: string };
	readonly isolation: z.infer<typeof containerIsolation>;
};
type Observed = {
	readonly containers: readonly IsolatedContainer[];
	readonly networks: readonly ProjectNetwork[];
	readonly volumes: readonly ProjectVolume[];
	readonly images: readonly ApprovedImage[];
	readonly running: readonly z.infer<typeof runningContainer>[];
};
type Project = Pick<LocalContainerPlan, "projectName" | "plan">;
type Service = LocalContainerPlan["plan"]["services"][string];
type Mount = NonNullable<IsolatedContainer["isolation"]["mounts"]>[number];

function sameSet(a: Iterable<string>, b: Iterable<string>) {
	return isDeepStrictEqual(new Set(a), new Set(b));
}

function capabilities(list: readonly string[] | null | undefined) {
	return (list ?? []).map((name) =>
		name.toUpperCase().replace(/^(?!CAP_|ALL$)/u, "CAP_"),
	);
}

function publishedPorts(bindings: z.infer<typeof ports>) {
	return Object.entries(bindings ?? {}).flatMap(([target, hosts]) =>
		(hosts ?? []).map(
			({ HostIp, HostPort }) => `${HostIp}:${HostPort}:${target}`,
		),
	);
}

const maskedPaths = [
	"/proc/acpi",
	"/proc/asound",
	"/proc/kcore",
	"/proc/keys",
	"/proc/latency_stats",
	"/proc/sched_debug",
	"/proc/scsi",
	"/proc/timer_list",
	"/proc/timer_stats",
	"/sys/firmware",
];
const readonlyPaths = [
	"/proc/bus",
	"/proc/fs",
	"/proc/irq",
	"/proc/sys",
	"/proc/sysrq-trigger",
];
const bridge = "com.docker.network.bridge";
const harmlessOptions = new Set([
	"com.docker.network.driver.mtu",
	`${bridge}.enable_icc`,
	`${bridge}.enable_ip_masquerade`,
	`${bridge}.host_binding_ipv4`,
]);

function joinsAnotherNamespace(mode: string) {
	return mode === "host" || mode.startsWith("container:");
}

function plannedMounts({ volumes = [] }: Service, projectName: string) {
	return volumes.map(({ type, source, target, read_only }) =>
		[
			type,
			type === "volume" ? `${projectName}_${source}` : source,
			posix.resolve(target),
			read_only !== true,
		].join("\n"),
	);
}

function isImageVolume(
	{ Type, Name, Destination, Driver }: Mount,
	declared: ApprovedImage["config"]["Volumes"],
) {
	return (
		Type === "volume" &&
		Driver === "local" &&
		/^[a-f0-9]{64}$/u.test(Name ?? "") &&
		Object.keys(declared ?? {}).some(
			(path) => posix.resolve(path) === posix.resolve(Destination),
		)
	);
}

function mountDrift(
	{ isolation: { mounts } }: IsolatedContainer,
	spec: Service,
	projectName: string,
	image: ApprovedImage | undefined,
) {
	const planned = new Set(plannedMounts(spec, projectName));
	for (const mount of mounts ?? []) {
		const { Type, Name, Source, Destination, Driver, RW } = mount;
		const found = [
			Type,
			Type === "volume" ? Name : Source,
			posix.resolve(Destination),
			RW,
		].join("\n");
		if (planned.delete(found) && (Type !== "volume" || Driver === "local"))
			continue;
		if (!isImageVolume(mount, image?.config.Volumes))
			return `has an unapproved mount at ${Destination}`;
	}
	return planned.size ? "is missing an approved mount" : undefined;
}

function serviceDrift(
	container: IsolatedContainer,
	spec: Service,
	projectName: string,
	{ networks, images }: Observed,
) {
	const { host, networking, user } = container.isolation;
	const image = images.find(({ id }) => id === container.image);
	if (
		host.Privileged ||
		host.Devices?.length ||
		host.DeviceRequests?.length ||
		host.DeviceCgroupRules?.length
	)
		return "has privileged access to this machine";
	if (
		[host.PidMode, host.IpcMode, host.UTSMode, host.UsernsMode].some(
			joinsAnotherNamespace,
		) ||
		host.CgroupnsMode !== "private"
	)
		return "shares a namespace outside its container";
	if (
		host.CapAdd?.length ||
		!sameSet(capabilities(host.CapDrop), capabilities(spec.cap_drop))
	)
		return "has different Linux capabilities";
	if (
		host.ReadonlyRootfs !== (spec.read_only === true) ||
		!sameSet(host.SecurityOpt ?? [], spec.security_opt ?? []) ||
		host.GroupAdd?.length ||
		maskedPaths.some((path) => !host.MaskedPaths?.includes(path)) ||
		readonlyPaths.some((path) => !host.ReadonlyPaths?.includes(path)) ||
		Object.keys(host.Sysctls ?? {}).length ||
		user !== (spec.user ?? image?.config.User)
	)
		return "has different container protections";
	if (host.VolumesFrom?.length) return "shares another container's mounts";
	const mounts = mountDrift(container, spec, projectName, image);
	if (mounts) return mounts;
	const planned = (spec.ports ?? []).map((port) => `${port}/tcp`);
	const active = publishedPorts(networking.Ports);
	if (
		host.PublishAllPorts ||
		!sameSet(publishedPorts(host.PortBindings), planned) ||
		((active.length || container.state.Status === "running") &&
			!sameSet(active, planned))
	)
		return "publishes different ports";
	const attached = Object.entries(networking.Networks ?? {});
	const attachedNames = attached.map(([name]) => name);
	const expected = spec.network_mode
		? [spec.network_mode]
		: (spec.networks ?? []).map((key) => `${projectName}_${key}`);
	if (
		!expected.includes(host.NetworkMode) ||
		attachedNames.some((name) => !expected.includes(name)) ||
		(container.state.Status !== "created" &&
			!sameSet(attachedNames, expected)) ||
		(!spec.network_mode &&
			attached.some(
				([name, { NetworkID }]) =>
					NetworkID &&
					!networks.some(
						(network) => network.name === name && network.id === NetworkID,
					),
			))
	)
		return "is attached to different networks";
	return undefined;
}

function intruderDrift(
	{ projectName, plan }: Project,
	{ containers, running }: Observed,
): ContainerDrift | undefined {
	const approved = new Set(containers.map(({ id }) => id));
	const joined = new Set(containers.map(({ id }) => `container:${id}`));
	const stored = new Set([
		...Object.keys(plan.volumes).map((key) => `${projectName}_${key}`),
		...containers.flatMap(({ isolation }) =>
			(isolation.mounts ?? []).flatMap(({ Name }) => (Name ? [Name] : [])),
		),
	]);
	const intruder = running.find(
		({ id, modes, mounts }) =>
			!approved.has(id) &&
			(modes.some((mode) => joined.has(mode)) ||
				(mounts ?? []).some(({ Name }) => Name && stored.has(Name))),
	);
	if (!intruder) return undefined;
	const name = intruder.name.replace(/^\//u, "");
	return {
		reason: `Container ${name} shares a namespace or volume with this deployment without approval`,
		commands: [`docker stop ${name}`, ...recreateCommands],
	};
}

export function containerDrift(
	{ projectName, plan }: Project,
	observed: Observed,
): ContainerDrift | undefined {
	const { containers, networks, volumes } = observed;
	for (const container of containers) {
		const spec = plan.services[container.name];
		const drift = spec
			? serviceDrift(container, spec, projectName, observed)
			: "is not part of the approved plan";
		if (drift)
			return {
				reason: `Service ${container.name} ${drift}`,
				commands: recreateCommands,
			};
	}
	for (const key of Object.keys(plan.volumes)) {
		const name = `${projectName}_${key}`;
		const volume = volumes.find((entry) => entry.name === name);
		if (
			volume &&
			(volume.driver !== "local" || Object.keys(volume.options ?? {}).length)
		)
			return {
				reason: `Volume ${key} stores its data outside Docker's own storage. Copy any data you need before you remove it`,
				commands: ["hobo down", `docker volume rm ${name}`, "hobo up"],
			};
	}
	for (const [key, declared] of Object.entries(plan.networks)) {
		const isolated = isIsolated(declared);
		const required = new Map(
			isolated ? Object.entries(declared.driver_opts) : [],
		);
		const approved = new Set(
			containers
				.filter(({ name }) => plan.services[name]?.networks?.includes(key))
				.map(({ id }) => id),
		);
		for (const network of networks) {
			if (network.name !== `${projectName}_${key}`) continue;
			const outsider = Object.entries(network.peers ?? {}).find(
				([id]) => !approved.has(id),
			)?.[1].Name;
			if (outsider)
				return {
					reason: `Container ${outsider} is attached to network ${key} without approval`,
					commands: [
						`docker network disconnect --force ${network.name} ${outsider}`,
						...recreateCommands,
					],
				};
			const foreign = network.project !== projectName;
			if (
				foreign ||
				network.internal !== isolated ||
				network.driver !== "bridge" ||
				Array.from(required).some(
					([option, value]) => network.options?.[option] !== value,
				) ||
				Object.keys(network.options ?? {}).some(
					(option) => !required.has(option) && !harmlessOptions.has(option),
				)
			)
				return {
					reason: `Network ${key} has different isolation`,
					commands: [
						...(containers.length ? ["hobo down"] : []),
						...(foreign || !containers.length
							? [`docker network rm ${network.name}`]
							: []),
						"hobo up",
					],
				};
		}
	}
	return intruderDrift({ projectName, plan }, observed);
}
