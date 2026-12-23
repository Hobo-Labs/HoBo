import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { runCdDeploySubcommand } from "../src/cd-deploy.js";
import {
	installMachine,
	type MachineAuthority,
	type RecoveryDecision,
} from "../src/cd-machine.js";
import { machineOwner, readState } from "../src/cd-machine-files.js";
import {
	BUILD_HEADER,
	LAUNCHD_EXIT_POLLS,
	LAUNCHD_QUIET_POLLS,
	stopLaunchdJob,
	systemServices,
} from "../src/cd-machine-service.js";
import { openCdRuntime } from "../src/cd-runtime.js";

it("promotes, reconciles and reads a real retained static application through a configured Camp", async () => {
	const home = await mkdtemp(join(tmpdir(), "cd-machine-"));
	const root = join(home, "installed");
	await mkdir(root);
	const camp = "east/shop";
	const file = join(home, "targets.json");
	const topology = join(home, "topology.json");
	await writeFile(
		topology,
		JSON.stringify({
			camps: [
				{
					campId: camp,
					yardId: "east",
					provider: "hobo-application",
					envType: "staging",
				},
			],
		}),
	);
	const opened = await openCdRuntime({
		env: { HOBO_CD_APPLICATION_TARGETS: file },
		home,
		cwd: home,
		simulate: false,
		topologyFiles: [topology],
	});
	if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
	const { host, cd, ctx } = opened.value;
	try {
		await writeFile(
			join(home, "app.json"),
			JSON.stringify({
				schemaVersion: "hobo.application/v1",
				bindle: "shop",
				kind: "static",
				arch: "universal",
				platform: "portable",
				entry: "index.html",
				version: "1",
				files: ["index.html"],
			}),
		);
		await writeFile(join(home, "index.html"), "hello");
		const result = await runCdDeploySubcommand(host, ["build", "record"], {
			file: "app.json",
			format: "json",
		});
		expect(result.ok, result.message).toBe(true);
		const [first] = await cd.build.list({});
		if (!first) throw new Error("No release");
		const allow = async (bind: string) =>
			writeFile(
				file,
				JSON.stringify([
					{
						tenant: ctx.tenant,
						camp,
						bindle: bind,
						allowed: [first.buildId],
						delivery: { type: "machine", root },
					},
				]),
			);
		await allow("different");
		const promote = await runCdDeploySubcommand(
			host,
			["promote", first.alias],
			{ camp, format: "json" },
		);
		expect(promote.ok, JSON.stringify(promote)).toBe(true);
		const tick = async () => {
			await cd.promotions.tick(ctx);
			await cd.rollouts.tick(ctx);
		};
		await tick();
		const reconcile = () =>
			runCdDeploySubcommand(host, ["reconcile"], { camp, format: "json" });
		expect(JSON.stringify(await reconcile())).toContain("BLOCKED");
		await expect(readFile(join(root, "active.json"))).rejects.toThrow();
		await allow("shop");
		const out = await reconcile();
		expect(out.ok, JSON.stringify(out)).toBe(true);
		expect(JSON.stringify(out)).toContain("CONVERGED");
		expect(
			await readFile(join(root, first.buildId.slice(7), "index.html"), "utf8"),
		).toBe("hello");
		expect(await readFile(join(root, "active.json"), "utf8")).toContain(
			first.buildId,
		);
	} finally {
		await opened.value.close();
		await rm(home, { recursive: true, force: true });
	}
});
it("checks service readiness, rolls back an unhealthy version and fences stale writers", async () => {
	const root = await mkdtemp(join(tmpdir(), "cd-activate-"));
	const changes: string[] = [];
	let fail = false;
	const service = {
		async change(name: string, action: string) {
			changes.push(name + action);
			if (fail) {
				fail = false;
				throw new Error("restart failed");
			}
		},
		async healthy() {
			return true;
		},
	};
	const target = {
		type: "machine" as const,
		root,
		service: { name: "shop", port: 8010 },
	};
	const entry = Buffer.from("a");
	const app = {
		spec: {
			schemaVersion: "hobo.application/v1" as const,
			bindle: "shop",
			kind: "service" as const,
			platform: "portable" as const,
			arch: "universal" as const,
			entry: "app.js",
			version: "1",
			files: ["app.js"],
		},
		files: new Map([["app.js", entry]]),
		entry,
	};
	const release = {
		app,
		owner: "one",
		build: `sha256:${"a".repeat(64)}`,
		fence: 2n,
		write: true,
		signal: new AbortController().signal,
	};
	try {
		expect(
			await installMachine(target, { ...release, write: false }, service),
		).toBe(false);
		expect(await installMachine(target, release, service)).toBe(true);
		expect(await installMachine(target, release, service)).toBe(true);
		expect(changes).toHaveLength(1);
		fail = true;
		await expect(
			installMachine(
				target,
				{ ...release, build: `sha256:${"b".repeat(64)}`, fence: 3n },
				service,
			),
		).rejects.toThrow();
		expect(changes).toHaveLength(3);
		expect(await readFile(join(root, "active.json"), "utf8")).toContain(
			release.build,
		);
		await expect(installMachine(target, release, service)).rejects.toThrow(
			/Stale/,
		);
		await expect(
			installMachine(target, { ...release, owner: "two", fence: 4n }, service),
		).rejects.toThrow();
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

it("stops a Camp's service instead of restoring a build its grant no longer allows, then accepts the next pass", async () => {
	const home = await mkdtemp(join(tmpdir(), "cd-revoked-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const root = join(home, "installed");
	await mkdir(root);
	const camp = "east/shop";
	const grants = join(home, "grants.json");
	const topology = join(home, "topology.json");
	const service = { name: "shop", port: 8010 };
	const changes: string[] = [];
	let failing = false;
	let beforeChange = async () => {};
	const spies = [
		vi.spyOn(systemServices, "available").mockResolvedValue(true),
		vi
			.spyOn(systemServices, "healthy")
			.mockImplementation(async () => !failing),
		vi
			.spyOn(systemServices, "change")
			.mockImplementation(async (_name, action) => {
				changes.push(action);
				await beforeChange();
				if (failing && action === "restart") throw new Error("restart failed");
			}),
	];
	onTestFinished(() => {
		for (const spy of spies) spy.mockRestore();
	});
	await writeFile(
		topology,
		JSON.stringify({
			camps: [
				{
					campId: camp,
					yardId: "east",
					provider: "hobo-application",
					envType: "staging",
				},
			],
		}),
	);
	const opened = await openCdRuntime({
		env: { HOBO_CD_APPLICATION_TARGETS: grants },
		home,
		cwd: home,
		simulate: false,
		topologyFiles: [topology],
	});
	if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
	onTestFinished(() => opened.value.close());
	const { host, cd, ctx } = opened.value;
	const spec = {
		schemaVersion: "hobo.application/v1" as const,
		bindle: "shop",
		kind: "service" as const,
		platform: "portable" as const,
		arch: "universal" as const,
		entry: "app.js",
		version: "1",
		files: ["app.js"],
	};
	const entry = Buffer.from("retired");
	await installMachine(
		{ type: "machine", root, service },
		{
			app: { spec, files: new Map([["app.js", entry]]), entry },
			owner: machineOwner(ctx.tenant, camp, "shop"),
			build: `sha256:${"a".repeat(64)}`,
			fence: 1n,
			write: true,
			signal: new AbortController().signal,
		},
	);
	await writeFile(join(home, "app.json"), JSON.stringify(spec));
	await writeFile(join(home, "app.js"), "replacement");
	const recorded = await runCdDeploySubcommand(host, ["build", "record"], {
		file: "app.json",
		format: "json",
	});
	expect(recorded.ok, recorded.message).toBe(true);
	const [next] = await cd.build.list({});
	if (!next) throw new Error("No release");
	const allow = (...allowed: string[]) =>
		writeFile(
			grants,
			JSON.stringify([
				{
					tenant: ctx.tenant,
					camp,
					bindle: "shop",
					allowed,
					delivery: { type: "machine", root, service },
				},
			]),
		);
	await allow(next.buildId, `sha256:${"a".repeat(64)}`);
	const promoted = await runCdDeploySubcommand(
		host,
		["promote", next.buildId],
		{ camp, format: "json" },
	);
	expect(promoted.ok, promoted.message).toBe(true);
	await cd.promotions.tick(ctx);
	await cd.rollouts.tick(ctx);
	const reconcile = async () =>
		JSON.stringify(
			await runCdDeploySubcommand(host, ["reconcile"], {
				camp,
				format: "json",
			}),
		);
	const active = async () =>
		(
			await readState(
				join(root, "active.json"),
				machineOwner(ctx.tenant, camp, "shop"),
			)
		).active?.build;
	changes.length = 0;
	failing = true;
	beforeChange = () => writeFile(grants, "[{");
	expect(await reconcile()).toContain("BLOCKED");
	expect(changes).toEqual(["restart"]);
	expect(await active()).toBe(next.buildId);
	await allow(next.buildId, `sha256:${"a".repeat(64)}`);
	failing = false;
	beforeChange = async () => {};
	await reconcile();
	expect(await active()).toBe(`sha256:${"a".repeat(64)}`);
	changes.length = 0;
	failing = true;
	beforeChange = () => writeFile(grants, "[]");
	expect(await reconcile()).toContain("BLOCKED");
	expect(changes).toEqual(["restart", "stop"]);
	expect(await active()).toBeUndefined();
	failing = false;
	beforeChange = async () => {};
	await allow(next.buildId);
	expect(await reconcile()).toContain("CONVERGED");
	expect(await active()).toBe(next.buildId);
});

async function switchedMachine() {
	const root = await mkdtemp(join(tmpdir(), "cd-switch-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const changes: string[] = [];
	const state = {
		decision: "approved" as RecoveryDecision | Error,
		revoked: "",
		stopAt: "",
		healthy: true,
	};
	const authority: MachineAuthority = {
		current: async () => true,
		restore: async (build) => {
			if (build === state.revoked) return "revoked";
			if (state.decision instanceof Error) throw state.decision;
			return state.decision;
		},
		checkpoint: async (phase) => {
			if (phase === state.stopAt) throw new Error("host stopped");
		},
	};
	const entry = Buffer.from("a");
	let fence = 1n;
	const install = (letter: string, approved = true) =>
		installMachine(
			{ type: "machine", root, service: { name: "shop", port: 8010 } },
			{
				app: {
					spec: {
						schemaVersion: "hobo.application/v1",
						bindle: "shop",
						kind: "service",
						platform: "portable",
						arch: "universal",
						entry: "app.js",
						version: "1",
						files: ["app.js"],
					},
					files: new Map([["app.js", entry]]),
					entry,
				},
				owner: "one",
				build: `sha256:${letter.repeat(64)}`,
				fence: fence++,
				write: true,
				approved,
				signal: new AbortController().signal,
			},
			{
				available: async () => true,
				change: async (_name, action) => {
					changes.push(action);
				},
				healthy: async () => state.healthy,
			},
			authority,
		);
	expect(await install("a")).toBe(true);
	changes.length = 0;
	return {
		state,
		changes,
		install,
		damage: () => rm(join(root, "a".repeat(64)), { recursive: true }),
		saved: () => readState(join(root, "active.json"), "one"),
	};
}

it("finishes an interrupted switch to a healthy build when the previous one was revoked", async () => {
	const { state, changes, install, saved } = await switchedMachine();
	state.stopAt = "during-health";
	await expect(install("b")).rejects.toThrow("host stopped");
	expect((await saved()).recovery?.build).toBe(`sha256:${"a".repeat(64)}`);
	state.stopAt = "";
	state.decision = "revoked";
	expect(await install("b")).toBe(true);
	expect(changes).toEqual(["restart"]);
	const { active, recovery } = await saved();
	expect(active?.build).toBe(`sha256:${"b".repeat(64)}`);
	expect(recovery).toBeUndefined();
});

it("keeps a healthy build serving when the next one is requested after an interrupted switch", async () => {
	const { state, changes, install, saved } = await switchedMachine();
	state.stopAt = "during-health";
	await expect(install("b")).rejects.toThrow("host stopped");
	state.stopAt = "";
	state.revoked = `sha256:${"a".repeat(64)}`;
	expect(await install("c")).toBe(true);
	expect(changes).toEqual(["restart", "restart"]);
	const { active, predecessor } = await saved();
	expect(active?.build).toBe(`sha256:${"c".repeat(64)}`);
	expect(predecessor?.build).toBe(`sha256:${"b".repeat(64)}`);
});

it("stops an interrupted install that has no recovery approval when another build is requested", async () => {
	const { state, changes, install, saved } = await switchedMachine();
	state.revoked = `sha256:${"a".repeat(64)}`;
	state.stopAt = "during-health";
	await expect(install("b")).rejects.toThrow("host stopped");
	expect((await saved()).recovery).toBeNull();
	state.stopAt = "";
	state.decision = "pending";
	expect(await install("c")).toBe(false);
	expect(changes).toEqual(["restart", "stop"]);
	expect(await install("c")).toBe(true);
});

it("recovers for an unapproved build without installing it", async () => {
	const { state, changes, install, saved } = await switchedMachine();
	await expect(install("b", false)).rejects.toThrow("not approved");
	expect(changes).toEqual([]);
	state.stopAt = "during-health";
	await expect(install("b")).rejects.toThrow("host stopped");
	state.stopAt = "";
	expect(await install("b", false)).toBe(false);
	expect((await saved()).active?.build).toBe(`sha256:${"a".repeat(64)}`);
	await expect(install("b", false)).rejects.toThrow("not approved");
	expect(changes).toEqual(["restart", "restart"]);
});

it("stops a healthy unapproved build when the previous one was revoked too", async () => {
	const { state, changes, install, saved } = await switchedMachine();
	state.stopAt = "during-health";
	await expect(install("b")).rejects.toThrow("host stopped");
	state.stopAt = "";
	state.decision = "revoked";
	expect(await install("b", false)).toBe(false);
	expect(changes).toEqual(["restart", "stop"]);
	expect((await saved()).active).toBeUndefined();
});

it("stops an interrupted switch to an unhealthy build when the previous one was revoked", async () => {
	const { state, changes, install, saved } = await switchedMachine();
	state.stopAt = "during-health";
	await expect(install("b")).rejects.toThrow("host stopped");
	state.stopAt = "";
	state.decision = "revoked";
	state.healthy = false;
	expect(await install("b")).toBe(false);
	expect(changes).toEqual(["restart", "stop"]);
	expect((await saved()).active).toBeUndefined();
});

it("does not keep a revoked, damaged build as a recovery target", async () => {
	const { state, install, damage, saved } = await switchedMachine();
	await damage();
	state.decision = "revoked";
	state.stopAt = "after-switch";
	await expect(install("b")).rejects.toThrow("host stopped");
	expect((await saved()).recovery).toBeNull();
	state.stopAt = "";
	state.decision = "approved";
	expect(await install("b")).toBe(true);
	expect((await saved()).active?.build).toBe(`sha256:${"b".repeat(64)}`);
});

it("upgrades a healthy machine while its recovery approval cannot be read", async () => {
	const { state, install } = await switchedMachine();
	state.decision = new Error("offline");
	expect(await install("b")).toBe(true);
});

it("signals each launchd process once and waits for it to exit", async () => {
	const stop = async (states: string[], refusals = 0) => {
		const signals: string[] = [];
		await stopLaunchdJob(
			"gui/501/shop",
			async ([command = "", ...args]) => {
				if (command !== "print") {
					signals.push([command, ...args].join(" "));
					if (signals.length <= refusals) throw new Error("Not signalled.");
					return { stdout: "" };
				}
				const [state = "", ...rest] = states;
				if (rest.length) states = rest;
				return { stdout: state };
			},
			async () => {},
		);
		return signals;
	};
	const running = "gui/501/shop = {\n\tstate = running\n\tpid = 42\n}";
	const stopped = "gui/501/shop = {\n\tstate = not running\n}";
	expect(await stop([stopped])).toEqual([]);
	const signal = "kill SIGTERM gui/501/shop";
	const draining = Array.from({ length: LAUNCHD_EXIT_POLLS }, () => running);
	expect(await stop([...draining, stopped])).toEqual([signal]);
	const throttled = Array.from(
		{ length: LAUNCHD_QUIET_POLLS - 1 },
		() => stopped,
	);
	expect(await stop([...throttled, ...draining, stopped])).toEqual([signal]);
	expect(await stop([running, running, stopped], 1)).toEqual([signal, signal]);
	expect(await stop([running, running.replace("42", "43"), stopped])).toEqual([
		signal,
		signal,
	]);
	await expect(stop([running])).rejects.toThrow("did not stop");
});

it("documents the build header that readiness checks read", async () => {
	const guide = await readFile(
		join(import.meta.dirname, "..", "CD.md"),
		"utf8",
	);
	const documented = guide.match(/x-hobo-build[\w-]*/giu) ?? [];
	expect(documented.length).toBeGreaterThan(0);
	expect([...new Set(documented.map((name) => name.toLowerCase()))]).toEqual([
		BUILD_HEADER,
	]);
});
