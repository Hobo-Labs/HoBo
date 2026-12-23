import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseLocalContainerApproval } from "../src/_generated/cue/localcontainers/parse.js";
import { parseJsonValue } from "../src/json.js";
import {
	hasProjectContainers,
	localContainerEngine,
	removeLocalContainers,
} from "../src/local-container-engine.js";
import type { LocalContainerPlan } from "../src/local-container-plan.js";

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
		networks: { entry: {}, internal: { internal: true } },
		volumes: { data: {} },
	},
};

type Member = {
	name: string;
	id: string;
	image: string;
	approval: string;
	state: string;
	health: string;
};
function inspected({ state, health, ...member }: Member) {
	return JSON.stringify({
		...member,
		state: {
			Status: state,
			...(health !== "none" && { Health: { Status: health } }),
		},
	});
}
const password = "17".repeat(32);
function fixture() {
	const before: Member[] = [];
	const state = {
		imageIds: [images.web, images.db],
		before,
		active: healthy.map((item): Member => ({ ...item })),
		running: false,
		failAfterCreate: false,
		incompleteShutdown: false,
		port: "127.0.0.1:8080",
		status: 200,
	};
	const commands: string[][] = [];
	const compose: Array<{ args: readonly string[]; stdin: string }> = [];
	const run = async (args: readonly string[], stdin?: string) => {
		commands.push([...args]);
		const current = state.running ? state.active : state.before;
		switch (args[0]) {
			case "image":
				return state.imageIds.join("\n");
			case "ps":
				return current.map((member) => member.id).join("\n");
			case "inspect":
				return current.map(inspected).join("\n");
			case "port":
				return state.port;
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
	const http = vi.fn(
		async (_url: RequestInfo | URL, _init?: RequestInit) =>
			new Response(null, { status: state.status }),
	);
	const engine = localContainerEngine(
		plan,
		snapshot,
		{ DB_PASSWORD: password },
		{ run, fetch: http },
	);
	return { state, commands, compose, http, engine };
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
		expect(http).toHaveBeenCalledWith(
			engine.primaryUrl,
			expect.objectContaining({ redirect: "manual" }),
		);
		await expect(engine.check()).resolves.toBe(true);
		await engine.close();
		expect(compose).toHaveLength(2);
		expect(compose[1]?.args).toContain("down");
		expect(compose[1]?.args).not.toContain("--volumes");
		expect(compose[1]?.args).not.toContain("-v");
		expect(state.running).toBe(false);
		expect(commands.flat().join(" ")).not.toContain(password);
		for (const args of commands.filter((args) => args[0] === "ps")) {
			expect(args).toContain(`label=com.docker.compose.project=${projectName}`);
		}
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
		["approval", "", "membership"],
		["image", images.db, "membership"],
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
			if (reason === "binding") state.port = "0.0.0.0:8080";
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
		await expect(engine.start()).rejects.toThrow("membership");
		expect(compose).toHaveLength(1);
		expect(compose[0]?.args).toContain("up");
	});

	it("rechecks all members, loopback and HTTP and refuses to delete a replacement", async () => {
		const { state, engine, compose } = fixture();
		await engine.start();
		state.status = 503;
		await expect(engine.check()).resolves.toBe(false);
		state.status = 200;
		state.port = "127.0.0.1:8888";
		await expect(engine.check()).resolves.toBe(false);
		state.port = "127.0.0.1:8080";
		const db = state.active.pop();
		if (!db) throw new Error("Missing database");
		await expect(engine.check()).resolves.toBe(false);
		state.active.push(db);
		db.health = "unhealthy";
		await expect(engine.check()).resolves.toBe(false);
		db.health = "healthy";
		await expect(engine.check()).resolves.toBe(true);
		db.id = "3".repeat(64);
		await expect(engine.check()).resolves.toBe(false);
		await expect(engine.close()).rejects.toThrow("identity changed");
		expect(compose).toHaveLength(1);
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
				return [images.web, images.db].join("\n");
			case "ps":
				return list.map(({ id }) => id).join("\n");
			case "inspect":
				return list.map(inspected).join("\n");
			case "port":
				return "127.0.0.1:8080";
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
			{ run, fetch: async () => new Response(null, { status: 200 }) },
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
			"membership",
		);
		expect(docker.containers.size).toBe(1);
	});
});
