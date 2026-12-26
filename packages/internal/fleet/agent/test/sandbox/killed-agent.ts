import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
	accessSync,
	constants,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { FleetLog, Sandbox } from "@hobo/fleet-core";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	configuredSandboxDrivers,
	platformCandidates,
	type SandboxSettings,
} from "../../src/sandbox/index.js";
import { recoverDeadAgents } from "../../src/sandbox/recovery.js";

const CGROUPS = "/sys/fs/cgroup";
const DEADLINE_MS = 60_000;
const STEPS = [
	["it claimed its directory", /^alive$/u],
	["it made the trial root", /^trial-[0-9a-f]+$/u],
	["it made the sandbox's directory", /^hobo-[0-9a-f]+$/u],
	["the forwarder is starting", /^hobo-[0-9a-f]+\/forwarder\/config\.json$/u],
	["the workload is starting", /^hobo-[0-9a-f]+\/runtime\.log$/u],
	["the workload has started", /^hobo-[0-9a-f]+\/init\.pid$/u],
	["a command is starting", /^hobo-[0-9a-f]+\/exec-1\.json$/u],
] as const;

function namesUnder(dir: string): readonly string[] {
	try {
		return readdirSync(dir, { recursive: true, encoding: "utf8" });
	} catch {
		return [];
	}
}

function cgroupsUnder(dir: string): readonly string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => join(dir, entry.name))
			.flatMap((child) => [child, ...cgroupsUnder(child)]);
	} catch {
		return [];
	}
}

function commandLines(): readonly string[] {
	return readdirSync("/proc")
		.filter((name) => /^[0-9]+$/u.test(name))
		.map((pid) => {
			try {
				return readFileSync(`/proc/${pid}/cmdline`, "utf8");
			} catch {
				return "";
			}
		});
}

function leftovers(run: string, dir: string, tags: readonly string[]) {
	const named = (names: readonly string[]) =>
		names.filter((name) => tags.some((tag) => name.includes(tag)));
	const id = dir.slice(dir.lastIndexOf("-"));
	return {
		directories: readdirSync(run).filter((name) => name.endsWith(id)),
		state: named(
			readdirSync(run)
				.filter((name) => name.startsWith("state-"))
				.flatMap((name) => namesUnder(join(run, name))),
		),
		cgroups: named(cgroupsUnder(CGROUPS)),
		processes: named(commandLines()),
	};
}

const NOTHING = { directories: [], state: [], cgroups: [], processes: [] };

function writableCgroupRoot(): string | undefined {
	for (const root of [CGROUPS, `${CGROUPS}/pids`])
		try {
			accessSync(join(root, "cgroup.procs"), constants.W_OK);
			return root;
		} catch {}
	return undefined;
}

export function runKilledAgentRecovery(
	input: Readonly<{ image: string; settings: SandboxSettings; log: FleetLog }>,
): void {
	const rootful = process.geteuid?.() === 0;
	const children: ChildProcess[] = [];
	const recoveries: Parameters<FleetLog>[1][] = [];
	const log: FleetLog = (event, fields) => {
		if (fields.component === "recovery") recoveries.push(fields);
		else input.log(event, fields);
	};
	let runtimeDir = "";
	let run = "/run/hobo-fleet";
	let live: Sandbox | undefined;

	const start = () => platformCandidates("linux", log, input.settings);

	async function killedWhen(reached: (dir: string, output: string) => boolean) {
		const before = new Set(readdirSync(run));
		const child = spawn(
			process.execPath,
			[
				"--import",
				fileURLToPath(
					new URL(
						"../../../../../../scripts/lib/ts-loader.mts",
						import.meta.url,
					),
				),
				fileURLToPath(new URL("./killed-agent-child.mts", import.meta.url)),
				input.image,
				input.settings.cacheDir,
			],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		children.push(child);
		let output = "";
		let errors = "";
		child.stdout.on("data", (chunk) => {
			output += String(chunk);
		});
		child.stderr.on("data", (chunk) => {
			errors += String(chunk);
		});
		const exited = once(child, "exit");
		const deadline = performance.now() + DEADLINE_MS;
		for (;;) {
			const name = readdirSync(run).find(
				(entry) => entry.startsWith("agent-") && !before.has(entry),
			);
			if (name !== undefined && reached(join(run, name), output)) {
				child.kill("SIGKILL");
				await exited;
				const dir = join(run, name);
				const tags = readdirSync(dir).flatMap(
					(entry) => /^hobo-([0-9a-f]{20})$/u.exec(entry)?.[1] ?? [],
				);
				return { dir, tags };
			}
			if (child.exitCode !== null || performance.now() > deadline)
				throw new Error(`the agent never got there: ${errors.slice(0, 500)}`);
			await pause(1);
		}
	}

	describe("an agent killed with SIGKILL, on this host's real runtime", () => {
		beforeAll(async () => {
			if (!rootful) {
				runtimeDir = mkdtempSync(join(tmpdir(), "k-"));
				vi.stubEnv("XDG_RUNTIME_DIR", runtimeDir);
				run = join(runtimeDir, `hobo-fleet-${process.getuid?.()}`);
			}
			const [driver] = await configuredSandboxDrivers({
				log,
				settings: input.settings,
			});
			live = await driver?.create({
				orderId: "live",
				image: input.image,
				limits: { memoryMb: 128, cpus: 1, pids: 64, diskMb: 32 },
				egressProxyUrl: "http://127.0.0.1:9",
				readOnlyMounts: [],
				hostDocker: false,
				fence: async () => true,
			});
		}, 2 * DEADLINE_MS);

		afterEach(() => {
			for (const child of children.splice(0)) child.kill("SIGKILL");
			recoveries.splice(0);
		});

		afterAll(async () => {
			await live?.destroy();
			vi.unstubAllEnvs();
			if (runtimeDir !== "")
				rmSync(runtimeDir, { recursive: true, force: true });
		}, DEADLINE_MS);

		async function expectLiveSandboxWorks(): Promise<void> {
			expect(
				await live?.exec({
					argv: ["true"],
					env: {},
					signal: AbortSignal.timeout(DEADLINE_MS),
					onOutput: () => undefined,
				}),
			).toEqual({ exitCode: 0 });
		}

		for (const [when, path] of STEPS)
			it(
				`leaves nothing after the next start, killed once ${when}`,
				async () => {
					const { dir, tags } = await killedWhen((agent) =>
						namesUnder(agent).some((name) => path.test(name)),
					);
					expect(existsSync(dir)).toBe(true);
					await start();
					expect(leftovers(run, dir, tags)).toEqual(NOTHING);
					expect(recoveries).toEqual([]);
					await expectLiveSandboxWorks();
				},
				2 * DEADLINE_MS,
			);

		it(
			"leaves job data behind until the next start, then nothing, killed while a job runs",
			async () => {
				const { dir, tags } = await killedWhen((_agent, output) =>
					output.includes("running"),
				);
				const [bundle = ""] = readdirSync(dir).filter((name) =>
					name.startsWith("hobo-"),
				);
				expect(
					readFileSync(join(dir, bundle, "exec-1.json"), "utf8"),
				).toContain("left-behind");
				expect(leftovers(run, dir, tags).state).not.toEqual([]);
				await start();
				expect(leftovers(run, dir, tags)).toEqual(NOTHING);
				await start();
				expect(recoveries).toEqual([]);
				await expectLiveSandboxWorks();
			},
			2 * DEADLINE_MS,
		);

		const cgroupRoot = rootful ? writableCgroupRoot() : undefined;
		if (cgroupRoot !== undefined)
			it("stops a workload that outlived its agent in a cgroup, and only that one", async () => {
				const tag = randomBytes(10).toString("hex");
				const foreign = join(cgroupRoot, `hobo-fleet-other-${tag.slice(0, 8)}`);
				const owned = join(cgroupRoot, `hobo-fleet/hobo-${tag}`);
				const workloads = [owned, foreign].map((cgroup) => {
					mkdirSync(cgroup, { recursive: true });
					const child = spawn("sleep", ["600"], { stdio: "ignore" });
					children.push(child);
					writeFileSync(join(cgroup, "cgroup.procs"), String(child.pid));
					return child;
				});
				const dead = join(run, `agent-${randomBytes(4).toString("hex")}`);
				mkdirSync(join(dead, `hobo-${tag}`), { recursive: true });
				const lifeline = createServer().listen(join(dead, "bound"));
				await once(lifeline, "listening");
				renameSync(join(dead, "bound"), join(dead, "alive"));
				await new Promise<void>((resolve) => lifeline.close(() => resolve()));
				await recoverDeadAgents(run, log);
				expect(recoveries).toEqual([]);
				expect(leftovers(run, dead, [tag])).toEqual(NOTHING);
				const [workload, stranger] = workloads;
				await vi.waitFor(() => expect(workload?.signalCode).toBe("SIGKILL"));
				expect([stranger?.exitCode, stranger?.signalCode]).toEqual([
					null,
					null,
				]);
				const strangerGone =
					stranger === undefined ? undefined : once(stranger, "exit");
				stranger?.kill("SIGKILL");
				await strangerGone;
				await vi.waitFor(() => rmdirSync(foreign));
			});
	});
}
