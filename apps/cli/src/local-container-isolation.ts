import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { LocalContainerPlan } from "./local-container-plan.js";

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
	imageVolumes: z.record(z.string(), z.object({})).nullish(),
	user: z.string(),
});
export const isolationFormat =
	'"isolation":{"host":{{json .HostConfig}},"networking":{{json .NetworkSettings}},"mounts":{{json .Mounts}},"imageVolumes":{{json .Config.Volumes}},"user":{{json .Config.User}}}';

export const projectNetwork = z.object({
	id: z.string(),
	name: z.string(),
	driver: z.string(),
	internal: z.boolean(),
	peers: z.record(z.string(), z.object({})).nullish(),
});
export type ProjectNetwork = z.infer<typeof projectNetwork>;
export const networkFormat =
	'{"id":{{json .Id}},"name":{{json .Name}},"driver":{{json .Driver}},"internal":{{json .Internal}},"peers":{{json .Containers}}}';

export const projectVolume = z.object({
	name: z.string(),
	driver: z.string(),
	options: z.record(z.string(), z.string()).nullish(),
});
export type ProjectVolume = z.infer<typeof projectVolume>;
export const volumeFormat =
	'{"name":{{json .Name}},"driver":{{json .Driver}},"options":{{json .Options}}}';

export type ContainerDrift = {
	readonly reason: string;
	readonly commands: readonly string[];
};
export const recreateCommands = ["hobo down", "hobo up"];

export type IsolatedContainer = {
	readonly id: string;
	readonly name: string;
	readonly state: { readonly Status: string };
	readonly isolation: z.infer<typeof containerIsolation>;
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
	declared: IsolatedContainer["isolation"]["imageVolumes"],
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
	{ isolation: { mounts, imageVolumes } }: IsolatedContainer,
	spec: Service,
	projectName: string,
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
		if (!isImageVolume(mount, imageVolumes))
			return `has an unapproved mount at ${Destination}`;
	}
	return planned.size ? "is missing an approved mount" : undefined;
}

function serviceDrift(
	container: IsolatedContainer,
	spec: Service,
	projectName: string,
	networks: readonly ProjectNetwork[],
) {
	const { host, networking, user } = container.isolation;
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
		)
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
		!host.MaskedPaths?.length ||
		!host.ReadonlyPaths?.length ||
		Object.keys(host.Sysctls ?? {}).length ||
		(spec.user !== undefined && user !== spec.user)
	)
		return "has different container protections";
	if (host.VolumesFrom?.length) return "shares another container's mounts";
	const mounts = mountDrift(container, spec, projectName);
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

export function containerDrift(
	{ projectName, plan }: Project,
	containers: readonly IsolatedContainer[],
	networks: readonly ProjectNetwork[],
	volumes: readonly ProjectVolume[],
): ContainerDrift | undefined {
	for (const container of containers) {
		const spec = plan.services[container.name];
		const drift = spec
			? serviceDrift(container, spec, projectName, networks)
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
	for (const [key, { internal = false }] of Object.entries(plan.networks)) {
		const approved = new Set(
			containers
				.filter(({ name }) => plan.services[name]?.networks?.includes(key))
				.map(({ id }) => id),
		);
		for (const network of networks) {
			if (network.name !== `${projectName}_${key}`) continue;
			const outsider = Object.keys(network.peers ?? {}).find(
				(id) => !approved.has(id),
			);
			if (outsider) {
				const id = outsider.slice(0, 12);
				return {
					reason: `Container ${id} is attached to network ${key} without approval`,
					commands: [
						`docker network disconnect --force ${network.name} ${id}`,
						...recreateCommands,
					],
				};
			}
			if (network.internal !== internal || network.driver !== "bridge")
				return {
					reason: `Network ${key} has different isolation`,
					commands: containers.length
						? recreateCommands
						: [`docker network rm ${network.name}`, "hobo up"],
				};
		}
	}
	return undefined;
}
