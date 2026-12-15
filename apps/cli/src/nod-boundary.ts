import { join } from "node:path";
import { nodBuildPlan, nodServerRequirements } from "@hobo/manifest-recipes";
import { z } from "zod";
import type { NodInstallation } from "./nod-journal.js";
import { NodError, type NodRunner } from "./nod-local.js";

const mismatch =
	"Nod’s Docker isolation has changed. Restore the original loopback port, private networks and storage mounts before retrying.";
const containerFields = `{
"name":{{json .Name}},
"running":{{json .State.Running}},
"mode":{{json .HostConfig.NetworkMode}},
"allPorts":{{json .HostConfig.PublishAllPorts}},
"bindings":{{json .HostConfig.PortBindings}},
"live":{{json .NetworkSettings.Ports}},
"networks":{{json .NetworkSettings.Networks}},
"mounts":{{json .Mounts}}
}`;
const networkFields = `{
"name":{{json .Name}},
"project":{{json (index .Labels "com.docker.compose.project")}},
"network":{{json (index .Labels "com.docker.compose.network")}},
"driver":{{json .Driver}},
"internal":{{json .Internal}},
"peers":{{json .Containers}}
}`;
const ports = z
	.record(
		z.string(),
		z.array(z.object({ HostIp: z.string(), HostPort: z.string() })).nullable(),
	)
	.nullable();
const container = z.object({
	name: z.string(),
	running: z.boolean(),
	mode: z.string(),
	allPorts: z.literal(false),
	bindings: ports,
	live: ports,
	networks: z
		.record(z.string(), z.object({ NetworkID: z.string() }))
		.nullable(),
	mounts: z
		.array(
			z.object({
				Type: z.enum(["bind", "volume"]),
				Name: z.string().optional(),
				Source: z.string(),
				Destination: z.string(),
				RW: z.boolean(),
			}),
		)
		.nullable(),
});
const network = z.object({
	name: z.string(),
	project: z.string(),
	network: z.string(),
	driver: z.literal("bridge"),
	internal: z.boolean(),
	peers: z.record(z.string(), z.object({})).nullable(),
});

function expectBoundary(valid: boolean) {
	if (!valid) throw new NodError(mismatch);
}

function checkPorts(values: z.infer<typeof ports>, published: boolean) {
	const bindings = Object.entries(values ?? {}).flatMap(([port, list]) =>
		(list ?? []).map((binding) => ({ port, ...binding })),
	);
	const [only] = bindings;
	expectBoundary(
		published
			? bindings.length === 1 &&
					only?.port === "4310/tcp" &&
					only.HostIp === "127.0.0.1" &&
					only.HostPort === "4310"
			: bindings.length === 0,
	);
}

function checkMounts(
	observed: z.infer<typeof container>["mounts"],
	service: string,
	record: NodInstallation,
	dir: string,
) {
	const { services } = nodServerRequirements();
	const volumes = new Map<string, string>();
	const binds = new Map<string, string>();
	if (
		service === "server" ||
		service === "postgres" ||
		service === "browser" ||
		service === "workspace"
	) {
		for (const [label, dest] of Object.entries(services[service].volumes)) {
			volumes.set(dest, `${record.project}_${label}`);
		}
	}
	const socket = "/var/run/docker.sock";
	if (service === "runtime") {
		binds.set(socket, socket);
		binds.set("/app/docker-proxy.mjs", join(dir, services.runtime.socketProxy));
	}
	if (service === "server") binds.set("/app/owner.md", join(dir, "owner.md"));
	if (service === "inference" && record.model) {
		binds.set(
			"/model.gguf",
			record.model === "auto"
				? join(dir, nodBuildPlan().model.file)
				: record.model,
		);
	}
	for (const { Type, Destination, Source, Name, RW } of observed ?? []) {
		if (Type === "volume") {
			expectBoundary(
				RW && volumes.get(Destination) === Name && volumes.delete(Destination),
			);
		} else {
			expectBoundary(
				RW === (Destination === socket) &&
					binds.get(Destination) === Source &&
					binds.delete(Destination),
			);
		}
	}
	expectBoundary(volumes.size === 0 && binds.size === 0);
}

function topology(local: boolean) {
	const { services } = nodServerRequirements();
	const attached = new Map<string, readonly string[]>([
		["postgres", services.postgres.networks],
		["runtime", services.runtime.networks],
		["browser", services.browser.networks],
		["workspace-network", services["workspace-network"].networks],
		["workspace", []],
		["server", services.server.networks],
	]);
	if (local) {
		attached.set("server", ["backend", "control", "local-model", "entry"]);
		attached.set("ingress", ["entry", "outbound"]);
		attached.set("model-api", ["local-model"]);
		attached.set("inference", ["local-model"]);
	}
	return attached;
}

export async function verifyNodBoundary(
	run: NodRunner,
	record: NodInstallation,
	services: Map<string, string>,
	dir: string,
) {
	try {
		const local = Boolean(record.model);
		const { project } = record;
		const prefix = `${project}_`;
		const attached = topology(local);
		const networks = new Set([...attached.values()].flat());
		const existing = await run("docker", [
			"network",
			"ls",
			"--no-trunc",
			"--filter",
			`name=^${prefix}`,
			"--format",
			"{{.Name}} {{.ID}}",
		]);
		const active = new Map<string, { id: string; peers: Set<string> }>();
		for (const line of existing ? existing.split("\n") : []) {
			const [name, id] = line.split(" ");
			if (!name || !id || !/^[a-f0-9]{64}$/u.test(id))
				throw new NodError(mismatch);
			const label = name.slice(prefix.length);
			expectBoundary(
				name.startsWith(prefix) && networks.has(label) && !active.has(name),
			);
			const info = network.parse(
				JSON.parse(
					await run("docker", [
						"network",
						"inspect",
						"--format",
						networkFields,
						id,
					]),
				),
			);
			const internal = local
				? label !== "outbound"
				: label === "backend" || label === "control";
			expectBoundary(
				info.name === name &&
					info.project === project &&
					info.network === label &&
					info.internal === internal,
			);
			active.set(name, { id, peers: new Set(Object.keys(info.peers ?? {})) });
		}
		for (const [service, id] of services) {
			const expected = attached.get(service);
			if (!expected || !/^[a-f0-9]{64}$/u.test(id))
				throw new NodError(mismatch);
			const actual = container.parse(
				JSON.parse(
					await run("docker", [
						"inspect",
						"--type",
						"container",
						"--format",
						containerFields,
						id,
					]),
				),
			);
			const named = service === "workspace" || service === "browser";
			expectBoundary(
				actual.name ===
					(named ? `/nod-${service}-${project}` : `/${project}-${service}-1`),
			);
			const published = service === (local ? "ingress" : "server");
			checkPorts(actual.bindings, published);
			checkPorts(actual.live, published && actual.running);
			checkMounts(actual.mounts, service, record, dir);
			const allowed = expected.map((label) => prefix + label);
			if (service === "workspace") {
				const firewall = services.get("workspace-network");
				expectBoundary(
					Boolean(firewall) && actual.mode === `container:${firewall}`,
				);
			} else {
				expectBoundary(allowed.includes(actual.mode));
			}
			const endpoints = Object.entries(actual.networks ?? {});
			expectBoundary(!actual.running || endpoints.length === allowed.length);
			for (const [name, endpoint] of endpoints) {
				expectBoundary(allowed.includes(name));
				const net = active.get(name);
				if (actual.running) {
					expectBoundary(
						net !== undefined &&
							endpoint.NetworkID === net.id &&
							net.peers.delete(id),
					);
				}
			}
		}
		for (const info of active.values()) expectBoundary(info.peers.size === 0);
	} catch {
		throw new NodError(mismatch);
	}
}
