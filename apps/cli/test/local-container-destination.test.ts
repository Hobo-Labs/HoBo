import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isJsonString } from "../src/json.js";
import {
	deployedResources,
	dockerFirewall,
	inspectDestination,
	loopbackPortAvailable,
} from "../src/local-container-destination.js";
import {
	containerProjectIdentity,
	fingerprint,
	readApprovedCompose,
	readContainerApproval,
} from "../src/local-container-plan.js";
import { stopAbandonedLocalContainers } from "../src/local-containers.js";
import { isolatedNetwork } from "./support/local-container-project.js";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(
		roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
	);
});
async function temporaryRoot() {
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "hobo-destination-")),
	);
	roots.push(root);
	return root;
}
const image = `sha256:${"1".repeat(64)}`;
const healthcheck = {
	test: ["CMD", "true"],
	interval: "1s",
	timeout: "1s",
	retries: 1,
};

async function owner(
	name: string,
	{
		port = 4312,
		minFreeDiskMib = 0,
		adoptedVolumes = [] as string[],
		extraVolume = false,
		target = "/data",
		tmpfs = [] as string[],
		environment = {} as Record<string, string>,
	} = {},
) {
	const root = await temporaryRoot();
	const project = join(root, name);
	const home = join(root, "home");
	const approvals = join(home, "local-containers");
	await mkdir(project);
	await mkdir(approvals, { recursive: true, mode: 0o700 });
	const raw = JSON.stringify({
		services: {
			web: {
				image,
				pull_policy: "never",
				container_name: `web-\${COMPOSE_PROJECT_NAME}`,
				networks: ["entry", "private"],
				ports: [`127.0.0.1:${port}:${port}`],
				volumes: [{ type: "volume", source: "data", target }],
				tmpfs,
				environment,
				healthcheck,
			},
		},
		networks: { entry: {}, private: isolatedNetwork },
		volumes: { data: {}, ...(extraVolume && { cache: {} }) },
	});
	await writeFile(join(project, "local.compose.json"), raw);
	await writeFile(
		join(approvals, `${containerProjectIdentity(project).id}.json`),
		JSON.stringify({
			schemaVersion: "hobo.local-containers/v1",
			projectDir: project,
			composeSha256: fingerprint(raw),
			images: { web: image },
			assets: {},
			files: {},
			secrets: {},
			destination: { minFreeDiskMib, adoptedVolumes },
		}),
		{ mode: 0o600 },
	);
	const approved = await readContainerApproval(project, home);
	const plan = await readApprovedCompose(project, approved.approval);
	return { project, home, port, destination: { ...approved, plan } };
}
type Owner = Awaited<ReturnType<typeof owner>>;

function sharedHost() {
	const state = {
		architecture: "x86_64",
		freeDiskMib: 100_000 as number | undefined,
		image: "linux/amd64",
		imageStorage: JSON.stringify({ id: image, config: {} }),
		inspected: "",
		engineVersion: "29.0.0",
		firewall: "enabled" as "enabled" | "disabled" | "unknown",
		emulated: [] as string[],
		workerRunning: false,
		occupied: new Set<number>(),
		containers: [] as {
			id: string;
			name: string;
			service: string;
			approval: string;
			project: string;
			port?: number;
			volume?: string;
		}[],
		networks: [] as { name: string; project: string }[],
		volumes: [] as {
			name: string;
			project: string;
			driver: string;
			options?: Record<string, string>;
		}[],
	};
	const listed = (entries: readonly object[]) =>
		entries.map((entry) => JSON.stringify(entry)).join("\n");
	const run = async (args: readonly string[]) => {
		switch (args[0]) {
			case "info":
				return JSON.stringify({
					OSType: "linux",
					Architecture: state.architecture,
					DockerRootDir: "/engine",
					ServerVersion: state.engineVersion,
				});
			case "image":
				return args.includes("{{.Os}}/{{.Architecture}}")
					? state.image
					: state.imageStorage;
			case "ps": {
				const filter = args[args.indexOf("--filter") + 1];
				return listed(
					state.containers.filter(
						({ port, volume }) =>
							!args.includes("--filter") ||
							[`publish=${port}`, `volume=${volume}`].includes(filter ?? ""),
					),
				);
			}
			case "inspect":
				return state.inspected;
			case "network":
				return listed(state.networks);
			case "volume":
				return args[1] === "ls"
					? state.volumes.map(({ name }) => name).join("\n")
					: listed(state.volumes);
			default:
				throw new Error(`Unexpected engine command ${args[0]}`);
		}
	};
	const inspect = ({ destination }: Owner) =>
		inspectDestination(destination, {
			run,
			freeDiskMib: async () => state.freeDiskMib,
			firewall: async () => state.firewall,
			emulates: async (architecture) => state.emulated.includes(architecture),
			workerRunning: async () => state.workerRunning,
			portAvailable: async (port) => !state.occupied.has(port),
		});
	async function install(target: Owner) {
		const { projectName, digest: approval } = target.destination;
		const { plan } = await inspect(target);
		for (const { kind, name, action } of plan.resources) {
			if (action !== "create") continue;
			const entry = { name, project: projectName };
			if (kind === "network") state.networks.push(entry);
			else if (kind === "volume")
				state.volumes.push({ ...entry, driver: "local" });
			else
				state.containers.push({
					...entry,
					id: name,
					name: `${name}-${projectName}`,
					service: name,
					approval,
					port: target.port,
				});
		}
		state.occupied.add(target.port);
	}
	const blockers = async (target: Owner) =>
		(await inspect(target)).plan.blockers;
	return { state, inspect, install, blockers };
}

describe.runIf(process.platform === "linux")("local destination", () => {
	it("plans a clean host once and reuses everything on the next run", async () => {
		const target = await owner("app");
		const { projectName } = target.destination;
		const host = sharedHost();
		const first = await host.inspect(target);
		expect(first).toEqual({
			inventory: {
				platform: "linux/amd64",
				engineVersion: "29.0.0",
				freeDiskMib: 100_000,
				port: { number: 4312, available: true },
				firewall: { state: "enabled", backend: undefined },
				outboundNetworks: [`${projectName}_entry`],
			},
			plan: {
				projectName,
				resources: [
					{ kind: "container", name: "web", action: "create" },
					{ kind: "network", name: `${projectName}_entry`, action: "create" },
					{ kind: "network", name: `${projectName}_private`, action: "create" },
					{ kind: "volume", name: `${projectName}_data`, action: "create" },
				],
				blockers: [],
			},
		});
		await host.install(target);
		const installed = structuredClone(host.state);
		const { plan } = await host.inspect(target);
		expect(plan.blockers).toEqual([]);
		expect(plan.resources).toEqual(
			first.plan.resources.map((resource) => ({
				...resource,
				action: "reuse",
			})),
		);
		await host.install(target);
		expect(host.state).toEqual(installed);
	});

	it("keeps two owners apart and refuses one owner's access to the other", async () => {
		const first = await owner("first");
		const second = await owner("second", { port: 4313 });
		const host = sharedHost();
		await host.install(first);
		const names = (target: Owner) =>
			deployedResources(target.destination)
				.filter(({ kind }) => kind !== "container")
				.map(({ name }) => name);
		expect(names(second).filter((name) => names(first).includes(name))).toEqual(
			[],
		);
		const planned = await host.inspect(second);
		expect(planned.plan.blockers).toEqual([]);
		expect(
			planned.plan.resources.every(({ action }) => action === "create"),
		).toBe(true);
		await host.install(second);
		expect(await host.blockers(first)).toEqual([]);

		await expect(
			readContainerApproval(first.project, second.home),
		).rejects.toThrow();
		const remove = vi.fn(async () => true);
		await expect(
			stopAbandonedLocalContainers(first.project, second.home, {
				exists: async () => true,
				remove,
			}),
		).rejects.toThrow("approval is missing");
		expect(remove).not.toHaveBeenCalled();
	});

	it("names the container that holds the port when two owners need the same one", async () => {
		const first = await owner("first");
		const second = await owner("second");
		const host = sharedHost();
		await host.install(first);
		expect(await host.blockers(second)).toEqual([
			{
				id: "port-in-use",
				instruction: expect.stringContaining(
					`Container web-${first.destination.projectName} is using it`,
				),
			},
		]);
		host.state.containers = [];
		expect(await host.blockers(second)).toEqual([
			{
				id: "port-in-use",
				instruction: expect.stringContaining("Another program is using it"),
			},
		]);
	});

	it("refuses resources with an unknown owner", async () => {
		const target = await owner("app");
		const { projectName } = target.destination;
		const { state, inspect } = sharedHost();
		state.containers.push({
			id: "1",
			name: `web-${projectName}`,
			service: "",
			approval: "",
			project: "",
		});
		state.networks.push({ name: `${projectName}_entry`, project: "" });
		state.volumes.push({
			name: `${projectName}_data`,
			project: "other",
			driver: "local",
		});
		const { plan } = await inspect(target);
		expect(plan.blockers.map(({ id }) => id)).toEqual([
			"unknown-container-owner",
			"unknown-network-owner",
			"unknown-volume-owner",
		]);
		expect(plan.resources.filter(({ action }) => action === "refuse")).toEqual([
			{ kind: "network", name: `${projectName}_entry`, action: "refuse" },
			{ kind: "volume", name: `${projectName}_data`, action: "refuse" },
		]);
	});

	it("adopts only an approved volume that exists and records it as adopted", async () => {
		const target = await owner("app", { adoptedVolumes: ["data"] });
		const name = `${target.destination.projectName}_data`;
		const { state, inspect, blockers } = sharedHost();
		expect(await blockers(target)).toMatchObject([
			{ id: "adopted-volume-missing" },
		]);
		state.volumes.push({ name, project: "", driver: "local" });
		const { plan } = await inspect(target);
		expect(plan.blockers).toEqual([]);
		expect(plan.resources).toContainEqual({
			kind: "volume",
			name,
			action: "adopt",
		});
		expect(deployedResources(target.destination)).toContainEqual({
			kind: "volume",
			name,
			origin: "adopted",
		});
	});

	it("refuses an adopted volume that is in use or stored elsewhere", async () => {
		const target = await owner("app", { adoptedVolumes: ["data"] });
		const name = `${target.destination.projectName}_data`;
		const { state, blockers } = sharedHost();
		state.volumes.push({
			name,
			project: "",
			driver: "local",
			options: { device: "/backup" },
		});
		state.containers.push({
			id: "1",
			name: "old-database",
			service: "",
			approval: "",
			project: "old",
			volume: name,
		});
		expect(await blockers(target)).toEqual([
			{
				id: "adopted-volume-unsupported",
				instruction: expect.not.stringContaining("volume rm"),
			},
			{
				id: "adopted-volume-in-use",
				instruction: expect.stringContaining("Stop container old-database"),
			},
		]);
	});

	const storage = (volumes: string[], database = "") =>
		JSON.stringify({
			id: image,
			config: {
				Volumes: Object.fromEntries(volumes.map((path) => [path, {}])),
				Env: ["LANG=en_US.utf8", ...(database ? [`PGDATA=${database}`] : [])],
			},
		});
	const postgres = "/var/lib/postgresql";
	const postgres17 = storage([`${postgres}/data`], `${postgres}/data`);
	const postgres18 = storage([postgres], `${postgres}/18/docker`);
	const unsaved = (...mounts: string[]) =>
		mounts.map((mount) => ({
			id: "unsaved-data",
			instruction: expect.stringContaining(`Mount a new volume at ${mount} in`),
		}));

	it("keeps attached data safe when the owner corrects the mount", async () => {
		const { state, blockers, install } = sharedHost();
		state.imageStorage = postgres17;
		const wrong = await owner("app", { target: postgres });
		expect(await blockers(wrong)).toEqual(unsaved(`${postgres}/data`));
		await install(wrong);
		state.inspected = JSON.stringify({
			image,
			service: "web",
			mounts: [
				{ Type: "volume", Name: "project_data", Destination: postgres },
				{
					Type: "volume",
					Name: "a".repeat(64),
					Destination: `${postgres}/data`,
				},
			],
			tmpfs: null,
			pgdata: `PGDATA=${postgres}/data`,
		});
		const copyFirst = {
			id: "unsaved-data",
			instruction: expect.stringContaining(
				`Copy any data out of ${postgres}/data in service web, then run \`hobo down\``,
			),
		};
		expect((await blockers(wrong))[0]).toEqual(copyFirst);
		const services = structuredClone(wrong.destination.plan.services);
		for (const { volumes = [] } of Object.values(services))
			for (const volume of volumes) volume.target = `${postgres}/data`;
		const corrected = {
			...wrong,
			destination: {
				...wrong.destination,
				plan: { ...wrong.destination.plan, services },
			},
		};
		for (const container of state.containers)
			container.approval = `sha256:${"9".repeat(64)}`;
		state.workerRunning = true;
		expect(await blockers(corrected)).toEqual([copyFirst]);
		state.workerRunning = false;
		expect((await blockers(corrected))[0]).toEqual(copyFirst);
		state.containers = [];
		state.inspected = "";
		state.occupied.clear();
		expect(await blockers(corrected)).toEqual([]);
	});

	it("refuses a wrong mount that a new approval adds to a running service", async () => {
		const { state, blockers, install } = sharedHost();
		const target = await owner("app", { target: postgres });
		await install(target);
		for (const container of state.containers)
			container.approval = `sha256:${"9".repeat(64)}`;
		state.workerRunning = true;
		state.imageStorage = postgres17;
		expect(await blockers(target)).toEqual(unsaved(`${postgres}/data`));
	});

	it.each([
		[
			"the older path of a newer image",
			postgres18,
			`${postgres}/data`,
			{},
			[postgres],
		],
		[
			"a chosen database outside every mount",
			postgres17,
			`${postgres}/data`,
			{ PGDATA: "/srv/db" },
			["/srv/db"],
		],
		[
			"every image volume inside it",
			storage(["/srv/db", "/srv/uploads"]),
			"/srv",
			{},
			["/srv/db", "/srv/uploads"],
		],
		[
			"an image volume beside a held database",
			storage([`${postgres}/data`, `${postgres}/wal`], `${postgres}/data`),
			postgres,
			{ PGDATA: `${postgres}/pgdata` },
			[`${postgres}/wal`],
		],
	])(
		"names what to mount for %s",
		async (_case, storage, target, environment, mounts) => {
			const { state, blockers } = sharedHost();
			state.imageStorage = storage;
			expect(
				await blockers(await owner("app", { target, environment })),
			).toEqual(unsaved(...mounts));
		},
	);

	it.each([
		["the database path", postgres17, { target: `${postgres}/data` }],
		["the parent that a newer image uses", postgres18, { target: postgres }],
		[
			"a database moved out of the image volume",
			postgres17,
			{ target: postgres, environment: { PGDATA: `${postgres}/pgdata` } },
		],
		[
			"one path for both images",
			postgres18,
			{
				target: `${postgres}/data`,
				environment: { PGDATA: `${postgres}/data` },
			},
		],
		[
			"a client that keeps backups elsewhere",
			postgres17,
			{ target: "/backup" },
		],
		[
			"an image volume kept in memory",
			storage(["/srv/data"]),
			{ target: "/srv", tmpfs: ["/srv/data:size=1m"] },
		],
		[
			"a path with the same prefix",
			storage(["/srv/data"]),
			{ target: "/srv/dat" },
		],
	])("accepts a volume for %s", async (_case, storage, options) => {
		const { state, blockers } = sharedHost();
		state.imageStorage = storage;
		expect(await blockers(await owner("app", options))).toEqual([]);
	});

	it("stops when the storage of an image cannot be read", async () => {
		const { state, blockers } = sharedHost();
		state.imageStorage = "unreadable";
		await expect(blockers(await owner("app"))).rejects.toThrow();
	});

	it("asks for hobo down when containers of an earlier approval have no worker", async () => {
		const target = await owner("app");
		const { state, blockers, install } = sharedHost();
		await install(target);
		for (const container of state.containers)
			container.approval = `sha256:${"9".repeat(64)}`;
		expect(await blockers(target)).toEqual([
			{
				id: "earlier-approval",
				instruction: expect.stringContaining("Run `hobo down`"),
			},
		]);
		state.workerRunning = true;
		expect(await blockers(target)).toEqual([]);
	});

	it("checks free space when a restored volume joins volumes that are still empty", async () => {
		const target = await owner("app", {
			minFreeDiskMib: 50_000,
			adoptedVolumes: ["data"],
			extraVolume: true,
		});
		const { projectName } = target.destination;
		const { state, blockers } = sharedHost();
		state.freeDiskMib = 1_000;
		state.volumes.push({
			name: `${projectName}_data`,
			project: "",
			driver: "local",
		});
		expect(await blockers(target)).toMatchObject([{ id: "insufficient-disk" }]);
		state.volumes.push({
			name: `${projectName}_cache`,
			project: projectName,
			driver: "local",
		});
		expect(await blockers(target)).toEqual([]);
	});

	it("runs images that the engine supports natively or through emulation", async () => {
		const target = await owner("app");
		const { state, blockers } = sharedHost();
		state.image = "linux/386";
		expect(await blockers(target)).toEqual([]);
		state.image = "linux/arm64";
		expect(await blockers(target)).toMatchObject([
			{ id: "unsupported-architecture" },
		]);
		state.emulated = ["arm64"];
		expect(await blockers(target)).toEqual([]);
	});

	it("requires the approved free space only for a first install", async () => {
		const target = await owner("app", { minFreeDiskMib: 50_000 });
		const { state, blockers, install } = sharedHost();
		expect(await blockers(target)).toEqual([]);
		state.freeDiskMib = 49_000;
		expect(await blockers(target)).toEqual([
			{
				id: "insufficient-disk",
				instruction: expect.stringContaining("Free 1000 MiB more"),
			},
		]);
		state.freeDiskMib = undefined;
		expect(await blockers(target)).toMatchObject([{ id: "insufficient-disk" }]);
		await install(target);
		expect(await blockers(target)).toEqual([]);
	});

	it("refuses an engine that would ignore the network isolation", async () => {
		const { state, blockers } = sharedHost();
		state.engineVersion = "27.5.1";
		expect(await blockers(await owner("app"))).toEqual([
			{
				id: "unsupported-engine",
				instruction: expect.stringContaining(
					"Update Docker Engine to version 28 or later",
				),
			},
		]);
	});

	it("refuses another architecture and an engine without firewall rules", async () => {
		const target = await owner("app");
		const { state, blockers } = sharedHost();
		state.architecture = "aarch64";
		state.firewall = "disabled";
		expect((await blockers(target)).map(({ id }) => id)).toEqual([
			"unsupported-architecture",
			"firewall-disabled",
		]);
	});
});

it.each([
	["no settings and no engine process", {}, "unknown"],
	["default settings", { args: ["dockerd"] }, "enabled"],
	["the settings file", { settings: '{"iptables":false}' }, "disabled"],
	["the command line", { args: ["dockerd", "--iptables=false"] }, "disabled"],
	[
		"a flag over the file",
		{ settings: '{"iptables":false}', args: ["dockerd", "--iptables=true"] },
		"enabled",
	],
	["invalid settings", { settings: "not json", args: ["dockerd"] }, "unknown"],
] satisfies [string, { settings?: string; args?: string[] }, string][])(
	"reads the firewall state from %s",
	async (_, { settings, args }, state) => {
		const root = await temporaryRoot();
		const paths = {
			pid: join(root, "docker.pid"),
			processes: root,
			settings: join(root, "daemon.json"),
		};
		if (settings) await writeFile(paths.settings, settings);
		if (args) {
			await writeFile(paths.pid, "42\n");
			await mkdir(join(root, "42"));
			await writeFile(join(root, "42", "cmdline"), args.join("\0"));
		}
		expect(await dockerFirewall(paths)).toBe(state);
	},
);

it("does not take unreadable engine settings for an active firewall", async () => {
	const root = await temporaryRoot();
	await mkdir(join(root, "daemon.json"));
	expect(
		await dockerFirewall({
			pid: join(root, "docker.pid"),
			processes: root,
			settings: join(root, "daemon.json"),
		}),
	).toBe("unknown");
});

it("finds the listener on a port that this account may not bind", async () => {
	const server = createServer();
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || isJsonString(address)) throw new Error("No port");
	const denied = async () => "EACCES";
	expect(await loopbackPortAvailable(address.port)).toBe(false);
	expect(await loopbackPortAvailable(address.port, denied)).toBe(false);
	server.close();
	await once(server, "close");
	expect(await loopbackPortAvailable(address.port)).toBe(true);
	expect(await loopbackPortAvailable(address.port, denied)).toBe(true);
});
