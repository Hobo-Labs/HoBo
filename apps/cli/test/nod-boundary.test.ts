import { nodBuildPlan } from "@hobo/manifest-recipes";
import { expect, it } from "vitest";
import { verifyNodBoundary } from "../src/nod-boundary.js";
import type { NodInstallation } from "../src/nod-journal.js";
import { NodError, type NodRunner } from "../src/nod-local.js";

const project = "hobo-nod-0123456789abcdef";
const dir = "/home/trial installation";
const id = (i: number) => i.toString(16).padStart(64, "0");
const volume = (kind: string, Destination: string) => ({
	Type: "volume",
	Destination,
	Name: `${project}_${kind}`,
	Source: "/docker/volume",
	RW: true,
});
const bind = (Source: string, Destination: string, RW = false) => ({
	Type: "bind",
	Source,
	Destination,
	RW,
});
const socket = "/var/run/docker.sock";
const publication = { "4310/tcp": [{ HostIp: "127.0.0.1", HostPort: "4310" }] };
function fixture(model: string | null = "auto", running = true) {
	const plan = nodBuildPlan();
	const record: NodInstallation = {
		project,
		model,
		phase: running ? "ready" : "stopped",
		revision: plan.revision,
		server: null,
		browser: null,
		workspace: null,
		firewall: null,
	};
	const services = new Map<string, string>();
	const containers = new Map<string, string>();
	const networks = new Map<
		string,
		{ id: string; internal: boolean; peers: Set<string> }
	>();
	function add(
		service: string,
		labels: string[],
		mounts: ReturnType<typeof volume | typeof bind>[],
	) {
		const key = id(services.size + 1);
		services.set(service, key);
		const endpoints = labels.map((label) => {
			const name = `${project}_${label}`;
			const network = networks.get(name) ?? {
				id: id(100 + networks.size),
				internal:
					label !== "outbound" &&
					(!!model || ["backend", "control"].includes(label)),
				peers: new Set<string>(),
			};
			if (running) network.peers.add(key);
			networks.set(name, network);
			return [name, { NetworkID: running ? network.id : "" }] as const;
		});
		const exposed = service === (model ? "ingress" : "server");
		containers.set(
			key,
			JSON.stringify({
				name: ["browser", "workspace"].includes(service)
					? `/nod-${service}-${project}`
					: `/${project}-${service}-1`,
				running,
				allPorts: false,
				bindings: exposed ? publication : {},
				live: !running
					? null
					: exposed
						? publication
						: service === "server"
							? { "4310/tcp": null }
							: {},
				mode:
					endpoints.at(0)?.[0] ??
					`container:${services.get("workspace-network")}`,
				networks: Object.fromEntries(endpoints),
				mounts,
			}),
		);
	}
	add("workspace-network", ["workspace"], []);
	add(
		"workspace",
		[],
		[
			volume("workspace-data", "/workspace"),
			volume("workspace-tools", "/home/node"),
		],
	);
	add("browser", ["browser"], [volume("browser-data", "/data")]);
	add(
		"postgres",
		["backend"],
		[volume("postgres-data", "/var/lib/postgresql/data")],
	);
	add(
		"runtime",
		["control"],
		[
			bind(socket, socket, true),
			bind(`${dir}/docker-proxy.mjs`, "/app/docker-proxy.mjs"),
		],
	);
	add(
		"server",
		model
			? ["backend", "control", "local-model", "entry"]
			: ["backend", "control", "outbound"],
		[
			volume("server-data", "/var/lib/nod"),
			volume("workspace-data", "/var/lib/nod/workspaces"),
			bind(`${dir}/owner.md`, "/app/owner.md"),
		],
	);
	if (model) {
		add("ingress", ["entry", "outbound"], []);
		add(
			"inference",
			["local-model"],
			[
				bind(
					model === "auto" ? `${dir}/${plan.model.file}` : model,
					"/model.gguf",
				),
			],
		);
		add("model-api", ["local-model"], []);
	}
	const run: NodRunner = async (command, args) => {
		if (command !== "docker" || args.join(" ").includes(".Env"))
			throw new Error("Unexpected request");
		const key = args.at(-1) ?? "";
		if (args[0] === "network") {
			if (args[1] === "ls")
				return Array.from(networks, ([name, n]) => `${name} ${n.id}`).join(
					"\n",
				);
			for (const [name, n] of networks) {
				if (n.id === key)
					return JSON.stringify({
						name,
						project,
						network: name.slice(project.length + 1),
						driver: "bridge",
						internal: n.internal,
						peers: Object.fromEntries(
							Array.from(n.peers, (peer) => [peer, {}]),
						),
					});
			}
		}
		if (args[0] === "inspect") return containers.get(key) ?? "";
		throw new Error("Unexpected operation");
	};
	function change(service: string, before: string, after: string) {
		const key = services.get(service) ?? "";
		const current = containers.get(key) ?? "";
		expect(current).toContain(before);
		containers.set(key, current.replace(before, after));
	}
	return {
		networks,
		change,
		services,
		verify: () => verifyNodBoundary(run, record, services, dir),
	};
}

it("accepts the model or owner-provider layout and legitimate stopped or incomplete retries", async () => {
	for (const model of ["auto", "/models/local.gguf", null]) {
		await fixture(model).verify();
		const partial = fixture(model, false);
		await partial.verify();
		partial.services.delete("server");
		partial.networks.delete(`${project}_backend`);
		await partial.verify();
	}
});

it("rejects exposure, swapped storage, extra mounts, namespace drift and missing live publication", async () => {
	for (const [service, before, after] of [
		["ingress", "127.0.0.1", "0.0.0.0"],
		["ingress", '"live":{"4310/tcp"', '"live":{"4311/tcp"'],
		["inference", '"allPorts":false', '"allPorts":true'],
		[
			"server",
			'"live":{"4310/tcp":null}',
			`"live":${JSON.stringify(publication)}`,
		],
		["workspace", `container:${id(1)}`, "host"],
		["workspace", "workspace-tools", "server-data"],
		["browser", "nod-browser-", "other-browser-"],
		["runtime", '"RW":false', '"RW":true'],
		["runtime", "docker-proxy.mjs", "other.mjs"],
		["inference", "/model.gguf", "/other.gguf"],
		[
			"model-api",
			'"mounts":[]',
			`"mounts":[${JSON.stringify(bind(socket, socket, true))}]`,
		],
		["server", '"NetworkID":"', '"NetworkID":"other'],
	] as const) {
		const trial = fixture();
		trial.change(service, before, after);
		await expect(trial.verify()).rejects.toThrow(NodError);
	}
});

it("rejects extra peers and missing isolation even with intact container labels", async () => {
	for (const label of [
		"control",
		"entry",
		"local-model",
		"workspace",
		"browser",
		"backend",
	]) {
		const trial = fixture();
		const network = trial.networks.get(`${project}_${label}`);
		if (!network) throw new Error("Missing fixture network");
		network.peers.add(id(50));
		await expect(trial.verify()).rejects.toThrow(NodError);
		network.peers.delete(id(50));
		network.internal = false;
		await expect(trial.verify()).rejects.toThrow(NodError);
	}
});
