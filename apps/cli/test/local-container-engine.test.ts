import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseLocalContainerApproval } from "../src/_generated/cue/localcontainers/parse.js";
import { parseJsonValue } from "../src/json.js";
import {
	hasProjectContainers,
	localContainerControl,
	localContainerEngine,
	mountedVolumes,
	refuseProjectDrift,
	removeLocalContainers,
} from "../src/local-container-engine.js";
import type { LocalContainerPlan } from "../src/local-container-plan.js";
import { isolatedNetwork } from "./support/local-container-project.js";

const snapshot = "/fixture/approved";
const projectName = `hobo-${"a".repeat(20)}`;
const digest = `sha256:${"b".repeat(64)}` as const;
const images = {
	web: `sha256:${"c".repeat(64)}`,
	db: `sha256:${"d".repeat(64)}`,
};
const healthy = [
	{
		name: "web",
		id: "1".repeat(64),
		image: images.web,
		approval: digest,
		state: "running",
		health: "healthy",
	},
	{
		name: "db",
		id: "2".repeat(64),
		image: images.db,
		approval: digest,
		state: "running",
		health: "healthy",
	},
];
const endpoint = { name: "web", port: 8080 };
const pinned = "registry.invalid/web:1";
const database = `registry.invalid/db@sha256:${"e".repeat(64)}`;
const healthcheck = {
	test: ["CMD", "ready"],
	interval: "5s",
	timeout: "2s",
	retries: 3,
};
const plan: LocalContainerPlan = {
	projectName,
	digest,
	endpoint,
	id: "a".repeat(64),
	approval: parseLocalContainerApproval({
		schemaVersion: "hobo.local-containers/v1",
		projectDir: "/fixture",
		composeSha256: "f".repeat(64),
		images,
		assets: {},
		files: {},
		secrets: { DB_PASSWORD: "hex" },
	}),
	plan: {
		services: {
			web: {
				image: pinned,
				pull_policy: "never",
				healthcheck,
				ports: ["127.0.0.1:8080:8080"],
				networks: ["entry", "internal"],
				environment: {
					PROJECT: "${COMPOSE_PROJECT_NAME}",
					PASSWORD: "${DB_PASSWORD}",
				},
				depends_on: { db: { condition: "service_healthy" } },
			},
			db: {
				image: database,
				pull_policy: "never",
				healthcheck,
				networks: ["internal"],
				volumes: [{ type: "volume", source: "data", target: "/var/lib/db" }],
			},
		},
		networks: { entry: {}, internal: isolatedNetwork },
		volumes: { data: {} },
	},
};

type PortBinding = { HostIp: string; HostPort: string };
function approvedIsolation(name: string) {
	const web = name === "web";
	const bindings = {
		"8080/tcp": [{ HostIp: "127.0.0.1", HostPort: "8080" }],
	};
	return {
		host: {
			Privileged: false,
			PublishAllPorts: false,
			ReadonlyRootfs: false,
			NetworkMode: `${projectName}_${web ? "entry" : "internal"}`,
			PidMode: "",
			IpcMode: "private",
			UTSMode: "",
			UsernsMode: "",
			CgroupnsMode: "private",
			CapAdd: null as string[] | null,
			CapDrop: null as string[] | null,
			SecurityOpt: null as string[] | null,
			Devices: null as { PathOnHost: string }[] | null,
			PortBindings: (web ? bindings : {}) as Record<string, PortBinding[]>,
			VolumesFrom: null as string[] | null,
			Sysctls: null as Record<string, string> | null,
			MaskedPaths: [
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
			],
			ReadonlyPaths: [
				"/proc/bus",
				"/proc/fs",
				"/proc/irq",
				"/proc/sys",
				"/proc/sysrq-trigger",
			],
			GroupAdd: null as string[] | null,
		},
		networking: {
			Ports: (web ? bindings : {}) as Record<string, PortBinding[] | null>,
			Networks: Object.fromEntries(
				(web ? ["entry", "internal"] : ["internal"]).map((key) => [
					`${projectName}_${key}`,
					{ NetworkID: `id-${key}` },
				]),
			),
		},
		mounts: [
			{
				Type: "volume",
				Name: "f".repeat(64),
				Source: "/engine/volumes/image",
				Destination: "/cache",
				Driver: "local",
				RW: true,
			},
			...(web
				? []
				: [
						{
							Type: "volume",
							Name: `${projectName}_data`,
							Source: "/engine/volumes/data",
							Destination: "/var/lib/db",
							Driver: "local",
							RW: true,
						},
					]),
		],
		user: "",
	};
}
type Isolation = ReturnType<typeof approvedIsolation>;
type Member = {
	drift?: (isolation: Isolation) => void;
	name: string;
	id: string;
	image: string;
	approval: string;
	state: string;
	health: string;
};
function inspected({ state, health, drift, ...member }: Member) {
	const isolation = approvedIsolation(member.name);
	if (state !== "running") isolation.networking.Ports = {};
	drift?.(isolation);
	return JSON.stringify({
		...member,
		approval: member.approval || null,
		isolation,
		state: {
			Status: state,
			...(health !== "none" && { Health: { Status: health } }),
		},
	});
}
function approvedNetworks(members: readonly Member[]) {
	return ["entry", "internal"].map((key) => ({
		id: `id-${key}`,
		name: `${projectName}_${key}`,
		driver: "bridge",
		project: projectName as string | null,
		options: (key === "internal"
			? { ...isolatedNetwork.driver_opts }
			: {}) as Record<string, string>,
		internal: key === "internal",
		peers: Object.fromEntries(
			members
				.filter(
					({ name, state }) =>
						state === "running" && (key === "internal" || name === "web"),
				)
				.map(({ id, name }) => [id, { Name: name }]),
		) as Record<string, { Name: string }>,
	}));
}
type Networks = ReturnType<typeof approvedNetworks>;
function networkCommand(
	args: readonly string[],
	members: readonly Member[],
	drift?: (networks: Networks) => void,
) {
	const networks = approvedNetworks(members);
	drift?.(networks);
	return networks
		.map((network) => (args[1] === "ls" ? network.id : JSON.stringify(network)))
		.join("\n");
}
function imageCommand(args: readonly string[], ids: readonly string[]) {
	return args.includes("{{.Id}}")
		? ids.join("\n")
		: ids
				.map((id) =>
					JSON.stringify({ id, config: { Volumes: { "/cache/": {} } } }),
				)
				.join("\n");
}
type Running = { id: string; name: string; modes: string[]; mounts: object[] };
function volumeCommand(
	args: readonly string[],
	options: Record<string, string> | null,
	project = projectName,
) {
	const name = `${projectName}_data`;
	return args[1] === "ls"
		? name
		: JSON.stringify({ name, driver: "local", project, options });
}
const gone = "6".repeat(64);
const password = "17".repeat(32);
function fixture(
	destination?: LocalContainerPlan["approval"]["destination"],
	publicOrigin?: string,
) {
	const before: Member[] = [];
	const state = {
		imageIds: [images.web, images.db],
		before,
		active: healthy.map((item): Member => ({ ...item })),
		running: false,
		failAfterCreate: false,
		incompleteShutdown: false,
		networkDrift: undefined as ((networks: Networks) => void) | undefined,
		volumeOptions: null as Record<string, string> | null,
		volumeProject: projectName,
		others: [] as Running[],
		vanished: [] as string[],
		replacement: undefined as Running | undefined,
		status: 200,
	};
	const commands: string[][] = [];
	const compose: Array<{ args: readonly string[]; stdin: string }> = [];
	const run = async (args: readonly string[], stdin?: string) => {
		commands.push([...args]);
		const current = state.running ? state.active : state.before;
		switch (args[0]) {
			case "image":
				return imageCommand(args, state.imageIds);
			case "ps":
				if (!args.includes("--all"))
					return [
						...state.others.map(({ id }) => id),
						...state.vanished.splice(0),
					].join("\n");
				return current.map((member) => member.id).join("\n");
			case "inspect":
				if (args.includes(gone)) {
					if (state.replacement) state.others.push(state.replacement);
					throw new Error("No such container");
				}
				if (state.others.some(({ id }) => args.includes(id)))
					return state.others
						.filter(({ id }) => args.includes(id))
						.map((other) => JSON.stringify(other))
						.join("\n");
				return current.map(inspected).join("\n");
			case "network":
				return networkCommand(args, current, state.networkDrift);
			case "volume":
				return volumeCommand(args, state.volumeOptions, state.volumeProject);
			case "compose":
				if (!stdin) throw new Error("Missing Compose input");
				compose.push({ args, stdin });
				if (args.includes("up")) {
					state.running = true;
					if (state.failAfterCreate) throw new Error("Interrupted startup");
				} else if (args.includes("down")) {
					state.running = state.incompleteShutdown;
				} else throw new Error("Unexpected Compose operation");
				return "";
			default:
				throw new Error("Unexpected engine command");
		}
	};
	const http = vi.fn(async (_url: string, _host?: string) => state.status);
	const engine = localContainerEngine(
		destination || publicOrigin
			? {
					...plan,
					approval: { ...plan.approval, destination, publicOrigin },
				}
			: plan,
		snapshot,
		{ DB_PASSWORD: password },
		{ run, status: http },
	);
	return { state, commands, compose, http, engine, run };
}

type Fixture = ReturnType<typeof fixture>;
function publishEverywhere({ networking }: Isolation) {
	networking.Ports["8080/tcp"] = [{ HostIp: "0.0.0.0", HostPort: "8080" }];
}

describe("local container lifecycle", () => {
	it("starts only verified immutable images with private stdin, no build or pull, and preserves volumes on shutdown", async () => {
		const { engine, commands, compose, http, state } = fixture();
		await expect(engine.start()).resolves.toMatchObject({ status: 200 });
		expect(commands[0]?.slice(-2)).toEqual([pinned, database]);
		expect(commands[0]?.slice(0, 2)).toEqual(["image", "inspect"]);
		expect(compose).toHaveLength(1);
		const up = compose[0];
		if (!up) throw new Error("Missing startup");
		expect(up.args.slice(0, 9)).toEqual([
			"compose",
			"--env-file",
			"/dev/null",
			"--project-directory",
			snapshot,
			"--project-name",
			projectName,
			"--file",
			"-",
		]);
		expect(up.args).toEqual(
			expect.arrayContaining([
				"up",
				"--detach",
				"--wait",
				"--no-build",
				"--pull",
			]),
		);
		expect(up.args[up.args.indexOf("--pull") + 1]).toBe("never");
		expect(parseJsonValue(up.stdin)).toMatchObject({
			services: {
				web: {
					image: images.web,
					environment: { PROJECT: projectName, PASSWORD: password },
					labels: { "io.hobo.approval": digest },
				},
				db: { image: images.db, labels: { "io.hobo.approval": digest } },
			},
		});
		expect(engine.primaryUrl).toBe("http://127.0.0.1:8080");
		expect(http).toHaveBeenCalledWith(engine.primaryUrl, "127.0.0.1:8080");
		await expect(engine.check()).resolves.toBe(true);
		await engine.close();
		expect(compose).toHaveLength(2);
		expect(compose[1]?.args).toContain("down");
		expect(compose[1]?.args).not.toContain("--volumes");
		expect(compose[1]?.args).not.toContain("-v");
		expect(state.running).toBe(false);
		expect(commands.flat().join(" ")).not.toContain(password);
		for (const args of commands.filter(
			(args) => args[0] === "ps" && args.includes("--all"),
		)) {
			expect(args).toContain(`label=com.docker.compose.project=${projectName}`);
		}
	});

	it("asks for the approved public host while connecting over loopback", async () => {
		const { engine, http } = fixture(undefined, "https://nod-1.example.test");
		await engine.start();
		expect(http).toHaveBeenCalledWith(
			"http://127.0.0.1:8080",
			"nod-1.example.test",
		);
	});

	it("refuses a volume with an unknown owner before any mutation", async () => {
		const { state, engine, compose } = fixture();
		state.volumeProject = "";
		await expect(engine.start()).rejects.toThrow(
			/^Volume data has an unknown owner\. .*Approve it as an adopted volume/u,
		);
		expect(compose).toEqual([]);
	});

	it("hands an adopted volume to Compose as external so that Compose never owns it", async () => {
		const { state, engine, compose } = fixture({
			minFreeDiskMib: 0,
			adoptedVolumes: ["data"],
		});
		state.volumeProject = "";
		await expect(engine.start()).resolves.toMatchObject({ status: 200 });
		expect(parseJsonValue(compose[0]?.stdin ?? "")).toMatchObject({
			volumes: { data: { external: true, name: `${projectName}_data` } },
		});
	});

	it.each([
		["reordered", [images.db, images.web]],
		["missing", [images.web]],
		["extra", [images.web, images.db, images.db]],
	] as const)(
		"refuses %s resolved image IDs before any mutation",
		async (_label, ids) => {
			const { state, engine, compose, http } = fixture();
			state.imageIds = [...ids];
			await expect(engine.start()).rejects.toThrow("image identity mismatch");
			expect(compose).toEqual([]);
			expect(http).not.toHaveBeenCalled();
		},
	);

	it.each([
		["approval", images.db, "Run `hobo down`, then `hobo up`"],
		["approval", "", "`docker rm --force 111111111111`, then `hobo down`"],
		["image", images.db, "`docker rm --force 111111111111`, then `hobo down`"],
	] as const)(
		"does not adopt or stop a conflicting project with a mismatched %s %s",
		async (reason, value, message) => {
			const { state, engine, compose } = fixture();
			const member = state.active[0];
			if (!member) throw new Error("Missing member");
			state.before = [{ ...member, [reason]: value }];
			await expect(engine.start()).rejects.toThrow(message);
			expect(compose).toEqual([]);
		},
	);

	it.each(["compose", "health", "binding", "http"] as const)(
		"rolls back an owned startup after %s failure",
		async (reason) => {
			const { state, engine, compose, http } = fixture();
			if (reason === "compose") state.failAfterCreate = true;
			if (reason === "binding")
				state.active = state.active.map((member) => ({
					...member,
					drift: publishEverywhere,
				}));
			if (reason === "health")
				state.active = state.active.map((member) => ({
					...member,
					health: "unhealthy",
				}));
			if (reason === "http") state.status = 503;
			await expect(engine.start()).rejects.toThrow();
			expect(compose).toHaveLength(2);
			expect(compose[1]?.args).toContain("down");
			expect(state.running).toBe(false);
			expect(http).toHaveBeenCalledTimes(reason === "http" ? 1 : 0);
		},
	);

	it("refuses destructive rollback after a foreign member appears during interrupted startup", async () => {
		const { state, engine, compose } = fixture();
		state.failAfterCreate = true;
		state.active = state.active.map((member) => ({
			...member,
			approval: images.db,
		}));
		await expect(engine.start()).rejects.toThrow(
			/^Service web .* HoBo stopped this start\. .*`docker rm --force 111111111111 222222222222`, then `hobo down`/u,
		);
		expect(compose).toHaveLength(1);
		expect(compose[0]?.args).toContain("up");
	});

	it("rechecks all members, loopback and HTTP and refuses to delete a replacement", async () => {
		const { state, engine, compose } = fixture();
		await engine.start();
		state.status = 503;
		await expect(engine.check()).resolves.toBe(false);
		state.status = 200;
		const db = state.active.pop();
		if (!db) throw new Error("Missing database");
		await expect(engine.check()).resolves.toBe(false);
		state.active.push(db);
		db.health = "unhealthy";
		await expect(engine.check()).resolves.toBe(false);
		db.health = "healthy";
		await expect(engine.check()).resolves.toBe(true);
		const [web] = state.active;
		if (!web) throw new Error("Missing web");
		db.id = "3".repeat(64);
		web.id = "4".repeat(64);
		const refusal =
			/^Service web runs in a replaced container\. .*`docker rm --force 444444444444 333333333333`, then `hobo down`/u;
		await expect(engine.check()).rejects.toThrow(refusal);
		await expect(engine.close()).rejects.toThrow(refusal);
		expect(compose).toHaveLength(1);
		state.active = [];
		await engine.close();
		expect(compose).toHaveLength(2);
	});

	it("reports incomplete shutdown while owned containers remain", async () => {
		const { state, engine } = fixture();
		await engine.start();
		state.incompleteShutdown = true;
		await expect(engine.close()).rejects.toThrow("shutdown is incomplete");
	});
});

function dockerProject() {
	const containers = new Map<string, Member>();
	const volumes = new Map<string, string>();
	const projects = new Set<string>();
	const removed: string[] = [];
	let created = 0;
	const docker = {
		containers,
		volumes,
		projects,
		removed,
		networkDrift: undefined as ((networks: Networks) => void) | undefined,
		duringUp: (_signal?: AbortSignal): Promise<void> | void => undefined,
		put(name: "web" | "db", state: string, health: string) {
			const existing = containers.get(name);
			created += existing ? 0 : 1;
			containers.set(name, {
				name,
				id: existing?.id ?? String(created).padStart(64, "0"),
				image: images[name],
				approval: digest,
				state,
				health,
				...(existing?.drift && { drift: existing.drift }),
			});
		},
	};
	const run = async (
		args: readonly string[],
		_stdin?: string,
		_timeout?: number,
		signal?: AbortSignal,
	) => {
		const list = Array.from(containers.values());
		switch (args[0]) {
			case "image":
				return imageCommand(args, [images.web, images.db]);
			case "ps":
				if (!args.includes("--all")) return "";
				return list.map(({ id }) => id).join("\n");
			case "inspect":
				return list.map(inspected).join("\n");
			case "network":
				return networkCommand(args, list, docker.networkDrift);
			case "volume":
				return volumeCommand(args, null);
			case "rm":
				for (const { id, name } of list)
					if (args.includes(id)) {
						containers.delete(name);
						containers.delete(`${name} copy`);
						removed.push(name);
					}
				return "";
			case "compose": {
				projects.add(args[args.indexOf("--project-name") + 1] ?? "");
				if (args.includes("down")) {
					expect(args).not.toContain("--volumes");
					containers.clear();
					return "";
				}
				if (!volumes.has("data")) volumes.set("data", "empty");
				await docker.duringUp(signal);
				if (
					list.some(
						({ id, state, health }) =>
							state !== "exited" &&
							health === "unhealthy" &&
							docker.containers.get("db")?.id === id,
					)
				)
					throw new Error("dependency failed to start");
				docker.put("db", "running", "healthy");
				docker.put("web", "running", "healthy");
				return "";
			}
			default:
				throw new Error("Unexpected engine command");
		}
	};
	const engine = () =>
		localContainerEngine(
			plan,
			snapshot,
			{ DB_PASSWORD: password },
			{ run, status: async () => 200 },
		);
	return { docker, run, engine };
}

describe("interrupted local container starts", () => {
	it("resumes a start stopped after the images were loaded", async () => {
		const { docker, engine } = dockerProject();
		const stop = new AbortController();
		const phases: string[] = [];
		await expect(
			engine().start((phase) => {
				phases.push(phase);
				stop.abort();
			}, stop.signal),
		).rejects.toThrow();
		expect(phases).toEqual(["Starting"]);
		expect(docker.containers.size).toBe(0);
		await expect(engine().start()).resolves.toMatchObject({ status: 200 });
		expect(docker.containers.size).toBe(2);
		expect(docker.volumes.size).toBe(1);
		expect([...docker.projects]).toEqual([projectName]);
	});

	it.each([
		["starting", "running", "starting", []],
		["healthy", "running", "healthy", []],
		["stopped", "exited", "unhealthy", []],
		["unhealthy", "running", "unhealthy", ["db"]],
		["crash-looping", "restarting", "starting", ["db"]],
	] as const)(
		"resumes after the worker was killed while the database was %s",
		async (_label, state, health, replaced) => {
			const { docker, engine } = dockerProject();
			docker.volumes.set("data", "owner file");
			docker.put("db", state, health);
			docker.put("web", "created", "none");
			const before = docker.containers.get("db")?.id;
			await expect(engine().start()).resolves.toMatchObject({ status: 200 });
			expect(docker.removed).toEqual(replaced);
			expect(docker.containers.get("db")?.id === before).toBe(!replaced.length);
			expect([...docker.containers.keys()].sort()).toEqual(["db", "web"]);
			expect([...docker.volumes]).toEqual([["data", "owner file"]]);
			expect([...docker.projects]).toEqual([projectName]);
		},
	);

	it("replaces both copies when a killed worker was swapping a container", async () => {
		const { docker, engine } = dockerProject();
		docker.volumes.set("data", "owner file");
		docker.put("db", "running", "healthy");
		const db = docker.containers.get("db");
		if (!db) throw new Error("Missing database");
		docker.containers.set("db copy", { ...db, id: "9".repeat(64) });
		await expect(engine().start()).resolves.toMatchObject({ status: 200 });
		expect(docker.removed).toEqual(["db", "db"]);
		expect([...docker.containers.keys()]).toEqual(["db", "web"]);
		expect([...docker.volumes]).toEqual([["data", "owner file"]]);
	});

	it("removes earlier leftovers when the retry is interrupted before startup", async () => {
		const { docker, engine } = dockerProject();
		docker.put("db", "running", "healthy");
		await expect(
			engine().start(undefined, AbortSignal.abort()),
		).rejects.toThrow();
		expect(docker.containers.size).toBe(0);
	});

	it("names the service and hobo down when rollback cannot remove its containers", async () => {
		const { state, engine } = fixture();
		state.failAfterCreate = true;
		state.incompleteShutdown = true;
		state.active = state.active.map((member) => ({
			...member,
			health: member.name === "db" ? "unhealthy" : "none",
		}));
		await expect(engine.start()).rejects.toThrow(
			/^Service db is unhealthy\. .*could not be removed\. Run `hobo down`/u,
		);
	});

	it("rolls back containers when the start is interrupted and keeps the volume", async () => {
		const { docker, engine } = dockerProject();
		const stop = new AbortController();
		docker.duringUp = (signal) => {
			docker.volumes.set("data", "owner file");
			docker.put("db", "running", "starting");
			stop.abort();
			signal?.throwIfAborted();
		};
		await expect(engine().start(undefined, stop.signal)).rejects.toThrow();
		expect(docker.containers.size).toBe(0);
		expect(docker.volumes.get("data")).toBe("owner file");
	});

	it.each([
		["unhealthy", "running", "unhealthy", "Service db is unhealthy"],
		["timed out", "running", "starting", "Service db timed out"],
		["stopped", "exited", "none", "Service db stopped"],
	] as const)(
		"names the database and the retry when it is %s and never reports checking",
		async (_label, state, health, reason) => {
			const { docker, engine } = dockerProject();
			docker.duringUp = () => {
				docker.put("db", state, health);
				docker.put("web", "created", "none");
				throw new Error("dependency failed to start");
			};
			const phases: string[] = [];
			const failed = engine().start((phase) => phases.push(phase));
			await expect(failed).rejects.toThrow(reason);
			await expect(failed).rejects.toThrow("Run `hobo up` again to retry");
			await expect(failed).rejects.toMatchObject({
				pending: new Set(["db", "web"]),
				failed: reason !== "Service db timed out",
			});
			await expect(failed).rejects.not.toThrow("Service web");
			expect(phases).toEqual(["Starting"]);
			expect(docker.containers.size).toBe(0);
			expect(docker.volumes.size).toBe(1);
			docker.duringUp = () => undefined;
			await expect(engine().start()).resolves.toMatchObject({ status: 200 });
		},
	);

	it("reports an engine failure instead of an empty project", async () => {
		const run = async () => {
			throw new Error("engine timed out");
		};
		await expect(
			hasProjectContainers(projectName, run, process.execPath),
		).rejects.toThrow("engine timed out");
		await expect(
			hasProjectContainers(
				projectName,
				run,
				join(import.meta.dirname, "missing.sock"),
			),
		).resolves.toBe(false);
	});

	it("removes abandoned containers from any approval and refuses a foreign project", async () => {
		const { docker, run } = dockerProject();
		docker.volumes.set("data", "owner file");
		docker.put("db", "running", "healthy");
		await removeLocalContainers(plan, run);
		expect(docker.containers.size).toBe(0);
		expect(docker.volumes.get("data")).toBe("owner file");
		docker.put("db", "running", "healthy");
		await removeLocalContainers(
			{ ...plan, digest: `sha256:${"0".repeat(64)}` },
			run,
		);
		expect(docker.containers.size).toBe(0);
		docker.put("db", "running", "healthy");
		const foreign = docker.containers.get("db");
		if (!foreign) throw new Error("Missing member");
		foreign.approval = "";
		await expect(removeLocalContainers(plan, run)).rejects.toThrow(
			"`docker rm --force",
		);
		expect(docker.containers.size).toBe(1);
	});
});

describe("local container drift", () => {
	const added = { HostIp: "127.0.0.1", HostPort: "9000" };
	const bind = (Source: string, Destination: string) => ({
		Type: "bind",
		Name: "",
		Source,
		Destination,
		Driver: "",
		RW: false,
	});
	const drifts: [string, string, (isolation: Isolation) => void][] = [
		[
			"an added network",
			"different networks",
			({ networking }) => {
				networking.Networks.bridge = { NetworkID: "id-bridge" };
			},
		],
		[
			"a same-named foreign network",
			"different networks",
			({ networking }) => {
				networking.Networks[`${projectName}_internal`] = { NetworkID: "other" };
			},
		],
		[
			"host networking",
			"different networks",
			({ host }) => {
				host.NetworkMode = "host";
			},
		],
		[
			"an extra published port",
			"different ports",
			({ host, networking }) => {
				host.PortBindings["9000/tcp"] = [added];
				networking.Ports["9000/tcp"] = [added];
			},
		],
		["a public listener", "different ports", publishEverywhere],
		[
			"every exposed port",
			"different ports",
			({ host }) => {
				host.PublishAllPorts = true;
			},
		],
		[
			"the Docker socket",
			"unapproved mount at /var/run/docker.sock",
			({ mounts }) => {
				mounts.push(bind("/var/run/docker.sock", "/var/run/docker.sock"));
			},
		],
		[
			"another project's volume",
			"unapproved mount at /var/lib/db",
			({ mounts }) => {
				for (const mount of mounts)
					if (mount.Destination === "/var/lib/db") mount.Name = "other_data";
			},
		],
		[
			"a removed volume",
			"missing an approved mount",
			({ mounts }) => {
				mounts.pop();
			},
		],
		[
			"an anonymous volume the image never declared",
			"unapproved mount at /etc/app",
			({ mounts }) => {
				mounts.push({
					Type: "volume",
					Name: "9".repeat(64),
					Source: "/engine/volumes/added",
					Destination: "/etc/app",
					Driver: "local",
					RW: true,
				});
			},
		],
		[
			"privileged mode",
			"privileged access",
			({ host }) => {
				host.Privileged = true;
			},
		],
		[
			"a host device",
			"privileged access",
			({ host }) => {
				host.Devices = [{ PathOnHost: "/dev/kmsg" }];
			},
		],
		[
			"an added capability",
			"different Linux capabilities",
			({ host }) => {
				host.CapAdd = ["CAP_SYS_ADMIN"];
			},
		],
		[
			"disabled confinement",
			"different container protections",
			({ host }) => {
				host.SecurityOpt = ["apparmor=unconfined"];
			},
		],
		[
			"unmasked system paths",
			"different container protections",
			({ host }) => {
				host.MaskedPaths = host.MaskedPaths.filter(
					(path) => path !== "/proc/scsi",
				);
			},
		],
		[
			"another group",
			"different container protections",
			({ host }) => {
				host.GroupAdd = ["0"];
			},
		],
		[
			"another user",
			"different container protections",
			(isolation) => {
				isolation.user = "0:0";
			},
		],
		[
			"the host cgroup namespace",
			"shares a namespace",
			({ host }) => {
				host.CgroupnsMode = "host";
			},
		],
		[
			"another container's mounts",
			"shares another container's mounts",
			({ host }) => {
				host.VolumesFrom = ["other"];
			},
		],
		[
			"the host process namespace",
			"shares a namespace",
			({ host }) => {
				host.PidMode = "host";
			},
		],
	];

	it.each(drifts)(
		"quarantines a restart after a container gained %s",
		async (_label, reason, drift) => {
			for (const status of ["exited", "running"]) {
				const { docker, engine } = dockerProject();
				docker.put("db", status, status === "running" ? "healthy" : "none");
				docker.put("web", status, status === "running" ? "healthy" : "none");
				const db = docker.containers.get("db");
				if (!db) throw new Error("Missing database");
				db.drift = drift;
				const before = [...docker.containers.values()];
				const failed = engine().start();
				await expect(failed).rejects.toThrow(reason);
				await expect(failed).rejects.toThrow(
					"HoBo changed nothing. Stored data was kept. Run `hobo down`, then `hobo up`",
				);
				expect([...docker.containers.values()]).toEqual(before);
				expect(docker.removed).toEqual([]);
				expect(docker.projects.size).toBe(0);
			}
		},
	);

	it("replaces a created leftover that never reached its networks", async () => {
		const { docker, engine } = dockerProject();
		docker.put("db", "created", "none");
		const db = docker.containers.get("db");
		if (!db) throw new Error("Missing database");
		db.drift = ({ networking }) => {
			networking.Networks = {};
		};
		docker.duringUp = () => {
			docker.containers.clear();
		};
		await expect(engine().start()).resolves.toMatchObject({ status: 200 });
	});

	const leftovers: [string, string, (state: Fixture["state"]) => void][] = [
		[
			"a volume that points at a host path",
			`Run \`hobo down\`, then \`docker volume rm ${projectName}_data\`, then \`hobo up\``,
			(state) => {
				state.volumeOptions = { type: "none", o: "bind", device: "/etc" };
			},
		],
		[
			"an outside peer on a leftover network",
			`Run \`docker network disconnect --force ${projectName}_internal outsider\`, then \`hobo down\``,
			(state) => {
				state.networkDrift = ([, internal]) => {
					if (internal) internal.peers["7".repeat(64)] = { Name: "outsider" };
				};
			},
		],
		[
			"a leftover network with a route off this machine",
			`Run \`docker network rm ${projectName}_internal\`, then \`hobo up\``,
			(state) => {
				state.networkDrift = ([, internal]) => {
					if (internal) internal.internal = false;
				};
			},
		],
		[
			"a leftover network that accounts on this machine can reach",
			`Run \`docker network rm ${projectName}_internal\`, then \`hobo up\``,
			(state) => {
				state.networkDrift = ([, internal]) => {
					if (internal) internal.options = {};
				};
			},
		],
		[
			"a same-named network from another tool",
			`Run \`docker network rm ${projectName}_entry\`, then \`hobo up\``,
			(state) => {
				state.networkDrift = ([entry]) => {
					if (entry) entry.project = null;
				};
			},
		],
		[
			"a leftover network that exposes unpublished ports",
			`Run \`docker network rm ${projectName}_entry\`, then \`hobo up\``,
			(state) => {
				state.networkDrift = ([entry]) => {
					if (entry)
						entry.options["com.docker.network.bridge.gateway_mode_ipv4"] =
							"nat-unprotected";
				};
			},
		],
	];
	it.each(leftovers)(
		"starts nothing when there is %s and no container",
		async (_label, recovery, drift) => {
			const { state, engine, compose } = fixture();
			drift(state);
			await expect(engine.start()).rejects.toThrow(recovery);
			expect(compose).toEqual([]);
		},
	);

	const networkDrifts: [string, string, (networks: Networks) => void][] = [
		[
			"an outside peer",
			"Container outsider is attached to network internal without approval",
			([, internal]) => {
				if (internal) internal.peers["7".repeat(64)] = { Name: "outsider" };
			},
		],
		[
			"an unapproved member as a peer",
			"Container db-1 is attached to network entry without approval",
			([entry]) => {
				if (entry) entry.peers["2".repeat(64)] = { Name: "db-1" };
			},
		],
		[
			"a route off this machine",
			"Network internal has different isolation",
			([, internal]) => {
				if (internal) internal.internal = false;
			},
		],
		[
			"an address on this machine",
			"Network internal has different isolation",
			([, internal]) => {
				if (internal)
					internal.options["com.docker.network.bridge.gateway_mode_ipv6"] =
						"nat";
			},
		],
	];
	it.each(networkDrifts)(
		"withholds readiness while a network has %s and recovers when it is gone",
		async (_label, reason, drift) => {
			const { state, engine, compose, commands } = fixture();
			await engine.start();
			state.networkDrift = drift;
			await expect(engine.check()).rejects.toThrow(reason);
			expect(compose).toHaveLength(1);
			expect(commands.some(([command]) => command === "rm")).toBe(false);
			state.networkDrift = undefined;
			await expect(engine.check()).resolves.toBe(true);
		},
	);

	it.each([
		["network namespace", [`container:${"2".repeat(64)}`], []],
		["stored data", ["bridge"], [{ Name: `${projectName}_data` }]],
	])(
		"withholds readiness while an outside container uses the database's %s",
		async (_label, modes, mounts) => {
			const { state, engine } = fixture();
			await engine.start();
			const other = { id: "8".repeat(64), name: "/intruder" };
			state.others = [{ ...other, modes: ["bridge"], mounts: [{}] }];
			await expect(engine.check()).resolves.toBe(true);
			state.others = [{ ...other, modes, mounts }];
			await expect(engine.check()).rejects.toThrow(
				/^Container intruder shares .*Run `docker stop intruder`, then `hobo down`/u,
			);
		},
	);

	it("accepts harmless daemon network defaults and containers that exit during the check", async () => {
		const { state, engine } = fixture();
		state.networkDrift = ([entry]) => {
			if (entry) entry.options["com.docker.network.driver.mtu"] = "1400";
		};
		await engine.start();
		const other = { id: "8".repeat(64), name: "/other", modes: ["bridge"] };
		state.others = [{ ...other, mounts: [] }];
		state.vanished = [gone];
		await expect(engine.check()).resolves.toBe(true);
		state.vanished = [gone];
		state.replacement = {
			...other,
			id: "5".repeat(64),
			modes: [`container:${"2".repeat(64)}`],
			mounts: [],
		};
		await expect(engine.check()).rejects.toThrow("shares a namespace");
	});

	it("resumes containers that mount the same file from an earlier snapshot", async () => {
		const { docker, run } = dockerProject();
		const work = "/fixture/.hobo/local-deployment-work";
		const current = `${work}/${"b".repeat(64)}`;
		const { web, db } = plan.plan.services;
		if (!web || !db) throw new Error("Missing service");
		const mount = {
			type: "bind" as const,
			source: `${current}/config.yml`,
			target: "/config.yml",
			read_only: true as const,
			bind: { create_host_path: false as const },
		};
		const engine = localContainerEngine(
			{
				...plan,
				plan: {
					...plan.plan,
					services: { web: { ...web, volumes: [mount] }, db },
				},
			},
			current,
			{ DB_PASSWORD: password },
			{ run, status: async () => 200 },
		);
		const mounting = (source: string) => {
			docker.put("web", "exited", "none");
			const member = docker.containers.get("web");
			if (member)
				member.drift = ({ mounts }) => {
					mounts.push(bind(source, "/config.yml"));
				};
		};
		mounting("/etc/config.yml");
		await expect(engine.start()).rejects.toThrow("unapproved mount");
		mounting(`${work}/${"a".repeat(64)}/config.yml`);
		await expect(
			engine.start(undefined, AbortSignal.abort()),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(docker.containers.size).toBe(0);
		mounting(`${work}/${"a".repeat(64)}/config.yml`);
		docker.duringUp = () => mounting(mount.source);
		await expect(engine.start()).resolves.toMatchObject({ status: 200 });
	});

	it("keeps drifted containers when the retry is interrupted and lets hobo down remove them", async () => {
		const { docker, run, engine } = dockerProject();
		docker.put("db", "exited", "none");
		const db = docker.containers.get("db");
		if (!db) throw new Error("Missing database");
		db.drift = publishEverywhere;
		await expect(
			engine().start(undefined, AbortSignal.abort()),
		).rejects.toThrow("Service db publishes different ports");
		expect(docker.containers.size).toBe(1);
		await expect(removeLocalContainers(plan, run)).resolves.toBe(true);
		await expect(engine().start()).resolves.toMatchObject({ status: 200 });
	});

	it("rolls back its own start when an outside container joins and names it", async () => {
		const { docker, engine } = dockerProject();
		docker.networkDrift = ([, internal]) => {
			if (internal && docker.containers.size)
				internal.peers["7".repeat(64)] = { Name: "outsider" };
		};
		await expect(engine().start()).rejects.toThrow(
			/^Container outsider .*HoBo stopped this start.*`docker network disconnect .*`hobo up` to retry\.$/u,
		);
		expect(docker.containers.size).toBe(0);
		expect(docker.volumes.size).toBe(1);
	});
});

describe("mounted volumes", () => {
	it("lists each volume once and asks Docker nothing more without containers", async () => {
		const run = vi
			.fn(async (_args: string[]) => "")
			.mockResolvedValueOnce("1\n2")
			.mockResolvedValueOnce("shared\nanonymous\n\nshared");
		expect(await mountedVolumes(projectName, run)).toEqual([
			"anonymous",
			"shared",
		]);
		expect(run.mock.calls[1]?.[0].slice(-2)).toEqual(["1", "2"]);
		run.mockClear();
		expect(await mountedVolumes(projectName, run)).toEqual([]);
		expect(run).toHaveBeenCalledOnce();
	});
});

describe("local container control", () => {
	it("refuses drift from the approval before a change starts anything", async () => {
		const { run, state } = fixture();
		state.running = true;
		await expect(
			refuseProjectDrift(plan, snapshot, run),
		).resolves.toBeUndefined();
		state.networkDrift = ([network]) => {
			if (network) network.peers["9".repeat(64)] = { Name: "outsider" };
		};
		await expect(refuseProjectDrift(plan, snapshot, run)).rejects.toThrow();
	});

	it("waits for health after a start and names the service that failed", async () => {
		const { run, state } = fixture();
		state.running = true;
		const set = (health: string) => {
			state.active = state.active.map((member) => ({ ...member, health }));
		};
		set("starting");
		const calls: string[] = [];
		const control = localContainerControl(plan, async (args, ...rest) => {
			if (args[0] !== "compose") return run(args, ...rest);
			calls.push(args.slice(3).join(" "));
			return "";
		});
		const resumed = control.resume();
		setTimeout(() => set("healthy"), 200);
		await resumed;
		expect(calls).toEqual(["start"]);
		set("unhealthy");
		await expect(control.retry()).rejects.toThrow("Service web is unhealthy");
		expect(calls.slice(1)).toEqual([
			"restart --no-deps --timeout 10 web db",
			"start",
		]);
		state.active = [];
		await expect(control.resume()).rejects.toThrow("did not start");
	});
});
