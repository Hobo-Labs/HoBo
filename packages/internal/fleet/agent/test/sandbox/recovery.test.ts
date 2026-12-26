import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { FleetLog } from "@hobo/fleet-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claimAgentDirectory } from "../../src/sandbox/agent-directory.js";
import {
	type RecoveryHost,
	recoverDeadAgents,
} from "../../src/sandbox/recovery.js";

const DEAD_TAG = "d".repeat(20);
const LIVE_TAG = "a".repeat(20);
const FOREIGN_TAG = "f".repeat(20);

const scratch: string[] = [];
const children: ChildProcess[] = [];
const servers: Server[] = [];
afterEach(async () => {
	for (const child of children.splice(0)) child.kill("SIGKILL");
	for (const server of servers.splice(0))
		await new Promise<void>((resolve) => server.close(() => resolve()));
	for (const dir of scratch.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function temporary(): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-rec-"));
	scratch.push(dir);
	return dir;
}

function recordingLog() {
	const reports: Parameters<FleetLog>[1][] = [];
	const log: FleetLog = (_event, fields) => reports.push(fields);
	return { reports, log };
}

function write(path: string, text = ""): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, text);
}

function filesUnder(dir: string): readonly string[] {
	return readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();
}

async function refused(socketPath: string): Promise<void> {
	await vi.waitFor(async () => {
		const socket = connect(socketPath);
		const answer = await Promise.race([
			once(socket, "connect").then(() => "answered"),
			once(socket, "error").then(([error]) => String(error)),
		]).catch(String);
		socket.destroy();
		expect(answer).toContain("ECONNREFUSED");
	});
}

async function lifeline(dir: string, alive: boolean): Promise<void> {
	const server = createServer((peer) => peer.destroy());
	const starting = `${dir}-binding`;
	mkdirSync(starting, { recursive: true });
	server.listen(join(starting, "alive"));
	await once(server, "listening");
	renameSync(starting, dir);
	if (alive) {
		servers.push(server);
		return;
	}
	await new Promise<void>((resolve) => server.close(() => resolve()));
	await refused(join(dir, "alive"));
}

type World = Readonly<{
	run: string;
	host: RecoveryHost;
	killed: number[];
	processes(): readonly string[];
	contents(): readonly string[];
}>;

function world(): World {
	const root = temporary();
	const run = join(root, "run");
	const proc = join(root, "proc");
	const cgroups = join(root, "cgroup");
	const killed: number[] = [];
	mkdirSync(run);
	write(join(proc, "self/mountinfo"), "21 1 0:1 / / rw - ext4 /dev/root rw\n");
	mkdirSync(cgroups);
	return {
		run,
		killed,
		host: {
			proc,
			cgroups,
			stopMs: 2_000,
			pollMs: 1,
			kill(pid) {
				killed.push(pid);
				rmSync(join(proc, String(pid)), { recursive: true });
			},
		},
		processes: () => readdirSync(proc).filter((name) => name !== "self"),
		contents: () => filesUnder(root),
	};
}

const LEFTOVERS = [
	"workload process",
	"forwarder process",
	"cgroups",
	"runtime state",
	"bundle files",
	"trial root",
] as const;
type Leftover = (typeof LEFTOVERS)[number];

function leave(
	{ run, host }: World,
	dir: string,
	tag: string,
	pids: number,
	leftovers: readonly Leftover[],
): void {
	const id = `hobo-${tag}`;
	const place = {
		"workload process": () =>
			write(
				join(host.proc, String(pids + 1), "cmdline"),
				`runsc-sandbox\0boot\0--bundle=${run}/agent-0/${id}\0`,
			),
		"forwarder process": () =>
			write(
				join(host.proc, String(pids + 2), "cmdline"),
				`/cache/runsc\0run\0--\0hobofwd-${tag}\0`,
			),
		cgroups: () => {
			mkdirSync(join(host.cgroups, `memory/hobo-fleet-${id}/inner/deep`), {
				recursive: true,
			});
			mkdirSync(join(host.cgroups, `unified/hobo-fleet/hobofwd-${tag}`), {
				recursive: true,
			});
		},
		"runtime state": () => {
			write(join(run, `state-runsc/${id}_sandbox:hobofwd-${tag}.state`));
			write(join(run, `state-runc/${id}/state.json`));
		},
		"bundle files": () => {
			write(join(dir, id, "config.json"));
			write(join(dir, id, "exec-1.json"), "MARK=job-data");
		},
		"trial root": () => write(join(dir, "trial-0/usr/x")),
	} satisfies Readonly<Record<Leftover, () => void>>;
	mkdirSync(join(dir, id), { recursive: true });
	for (const leftover of leftovers) place[leftover]();
}

function subsets<T>(items: readonly T[]): readonly (readonly T[])[] {
	return Array.from({ length: 2 ** items.length }, (_, chosen) =>
		items.filter((_item, index) => (chosen & (1 << index)) !== 0),
	);
}

async function besideOthers(made: World): Promise<void> {
	const { run, host } = made;
	const live = join(run, "agent-aaaaaaaa");
	await lifeline(live, true);
	leave(made, live, LIVE_TAG, 100, LEFTOVERS);
	mkdirSync(join(host.cgroups, "memory/hobo-fleet-agent-host"));
	mkdirSync(join(host.cgroups, `memory/hobo-${FOREIGN_TAG}`));
	write(join(run, `state-runsc/hobo-${FOREIGN_TAG}.state`));
	write(join(run, "state-runsc/null-netns"));
	write(join(run, "agent-notes/keep"));
	write(join(run, "dead-dddddddd.txt"));
	write(join(host.proc, "201/cmdline"), `runsc\0--\0hobo-${FOREIGN_TAG}\0`);
	write(
		join(host.proc, "202/cmdline"),
		`tail\0-f\0${run}/agent-dddddddd/hobo-${DEAD_TAG}/runtime.log\0`,
	);
	symlinkSync(join(run, "agent-notes"), join(run, "dead-eeeeeeee"));
}

describe("recoverDeadAgents", () => {
	it("finishes from every state a killed agent or a killed recovery leaves, and touches nothing else", async () => {
		for (const leftovers of subsets(LEFTOVERS))
			for (const state of ["agent", "dead"]) {
				const made = world();
				await besideOthers(made);
				const others = made.contents();
				const dir = join(made.run, `${state}-dddddddd`);
				if (state === "agent") await lifeline(dir, false);
				leave(made, dir, DEAD_TAG, 300, leftovers);
				const { reports, log } = recordingLog();
				await recoverDeadAgents(made.run, log, made.host);
				const left = made
					.contents()
					.filter((path) => !others.includes(path))
					.filter((path) => !/^(?:cgroup|run)\/[a-z-]+$/u.test(path))
					.filter((path) => path !== "cgroup/unified/hobo-fleet");
				const what = `${state} with ${leftovers.join(", ")}`;
				expect({ what, left, reports }).toEqual({
					what,
					left: [],
					reports: [],
				});
				expect(
					others.filter((path) => !made.contents().includes(path)),
				).toEqual([]);
			}
	});

	it("keeps the directory that names the sandboxes until everything they own is gone, then retries", async () => {
		const made = world();
		const dir = join(made.run, "agent-dddddddd");
		await lifeline(dir, false);
		leave(made, dir, DEAD_TAG, 300, LEFTOVERS);
		const stubborn: RecoveryHost = {
			...made.host,
			stopMs: 100,
			kill: () => undefined,
		};
		const first = recordingLog();
		await recoverDeadAgents(made.run, first.log, stubborn);
		expect(first.reports).toEqual([
			{
				component: "recovery",
				directory: "dead-dddddddd",
				reason: "Error: processes of a dead agent still run",
			},
		]);
		expect(existsSync(join(made.run, `dead-dddddddd/hobo-${DEAD_TAG}`))).toBe(
			true,
		);
		const second = recordingLog();
		await recoverDeadAgents(made.run, second.log, made.host);
		expect(second.reports).toEqual([]);
		expect(made.processes()).toEqual([]);
		expect(readdirSync(made.run).sort()).toEqual(["state-runc", "state-runsc"]);
	});

	it("has nothing left when it returns, also when other agents start at the same moment", async () => {
		const made = world();
		const dir = join(made.run, "agent-dddddddd");
		await lifeline(dir, false);
		leave(made, dir, DEAD_TAG, 300, LEFTOVERS);
		const { reports, log } = recordingLog();
		const leftWhenDone = await Promise.all(
			Array.from({ length: 4 }, async () => {
				await recoverDeadAgents(made.run, log, made.host);
				return made
					.contents()
					.filter((path) => path.includes(DEAD_TAG) || /dddd/u.test(path));
			}),
		);
		expect(leftWhenDone).toEqual([[], [], [], []]);
		expect(reports).toEqual([]);
	});

	it("stops processes a dying runtime starts while recovery runs", async () => {
		const made = world();
		const dir = join(made.run, "agent-dddddddd");
		await lifeline(dir, false);
		leave(made, dir, DEAD_TAG, 300, ["workload process"]);
		let births = 3;
		await recoverDeadAgents(made.run, recordingLog().log, {
			...made.host,
			kill(pid) {
				made.host.kill(pid);
				births -= 1;
				if (births > 0)
					leave(made, join(made.run, "dead-dddddddd"), DEAD_TAG, 300 + births, [
						"workload process",
					]);
			},
		});
		expect(made.killed).toHaveLength(3);
		expect(made.processes()).toEqual([]);
	});

	it("looks once more after a quiet scan, for a process that was just being started", async () => {
		const made = world();
		const dir = join(made.run, "agent-dddddddd");
		await lifeline(dir, false);
		leave(made, dir, DEAD_TAG, 300, ["workload process"]);
		const pollMs = 200;
		let born = false;
		await recoverDeadAgents(made.run, recordingLog().log, {
			...made.host,
			pollMs,
			kill(pid) {
				made.host.kill(pid);
				if (born) return;
				born = true;
				setTimeout(
					() =>
						leave(made, join(made.run, "dead-dddddddd"), DEAD_TAG, 310, [
							"forwarder process",
						]),
					pollMs * 1.5,
				);
			},
		});
		expect(made.killed).toHaveLength(2);
		expect(made.processes()).toEqual([]);
	});

	it("removes what an agent killed while claiming its directory left, not one that listens already", async () => {
		const made = world();
		mkdirSync(join(made.run, "starting-dddddddd"));
		await lifeline(join(made.run, "starting-eeeeeeee"), false);
		await lifeline(join(made.run, "starting-aaaaaaaa"), true);
		const { reports, log } = recordingLog();
		await recoverDeadAgents(made.run, log, made.host);
		expect(
			readdirSync(made.run).filter((name) => /^(?:starting|dead)-/u.test(name)),
		).toEqual(["starting-aaaaaaaa"]);
		expect(reports).toEqual([]);
	});

	it("claims another directory when a recovery takes the first one before it listens", async () => {
		const run = temporary();
		const claim = claimAgentDirectory(run);
		const [first = ""] = readdirSync(run);
		renameSync(join(run, first), join(run, "dead-dddddddd"));
		const { path } = await claim;
		expect(readdirSync(run).sort()).toEqual(
			[path.slice(run.length + 1), "dead-dddddddd"].sort(),
		);
	});

	it("leaves and reports an agent directory without a socket, since nothing proves its agent dead", async () => {
		const made = world();
		const dir = join(made.run, "agent-dddddddd");
		leave(made, dir, DEAD_TAG, 300, LEFTOVERS);
		const before = made.contents();
		const { reports, log } = recordingLog();
		await recoverDeadAgents(made.run, log, made.host);
		expect(made.contents()).toEqual(before);
		expect(reports).toEqual([
			{
				component: "recovery",
				directory: "agent-dddddddd",
				reason: "its agent may still run: ENOENT",
			},
		]);
	});

	it("deletes nothing under a directory that something is still mounted in", async () => {
		const made = world();
		const dir = join(made.run, "agent-dddddddd");
		await lifeline(dir, false);
		leave(made, dir, DEAD_TAG, 300, ["trial root"]);
		const mounted = join(made.run, "dead-dddddddd/trial-0/usr");
		writeFileSync(
			join(made.host.proc, "self/mountinfo"),
			`30 21 0:1 /usr ${mounted} ro - ext4 /dev/root rw\n`,
		);
		const { reports, log } = recordingLog();
		await recoverDeadAgents(made.run, log, made.host);
		expect(existsSync(join(mounted, "x"))).toBe(true);
		expect(reports).toEqual([
			expect.objectContaining({
				reason: expect.stringContaining("is a mount"),
			}),
		]);
	});

	it("never takes the directory of an agent that is still claiming it", async () => {
		const run = temporary();
		const { reports, log } = recordingLog();
		let claiming = true;
		const sweeps = (async () => {
			while (claiming) {
				await recoverDeadAgents(run, log);
				await pause(0);
			}
		})();
		const claims = await Promise.all(
			Array.from({ length: 24 }, () => claimAgentDirectory(run)),
		);
		claiming = false;
		await sweeps;
		await recoverDeadAgents(run, log);
		expect(readdirSync(run).sort()).toEqual(
			claims.map(({ path }) => path.slice(run.length + 1)).sort(),
		);
		expect(reports).toEqual([]);
	});

	it("reclaims an agent only once the kernel has killed it, with its real runtime processes", async () => {
		const run = temporary();
		const agent = spawn(
			process.execPath,
			[
				"--import",
				fileURLToPath(
					new URL(
						"../../../../../../scripts/lib/ts-loader.mts",
						import.meta.url,
					),
				),
				fileURLToPath(new URL("./agent-claim-child.mts", import.meta.url)),
				run,
			],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		children.push(agent);
		const [line] = await once(agent.stdout, "data");
		const dir = String(line).trim();
		mkdirSync(join(dir, `hobo-${DEAD_TAG}`));
		const runtime = (tag: string) => {
			const child = spawn(
				process.execPath,
				[
					"-e",
					"setInterval(() => {}, 60_000)",
					"--",
					`--bundle=/x/hobo-${tag}`,
				],
				{ argv0: "runsc-sandbox", stdio: "ignore" },
			);
			children.push(child);
			return child;
		};
		const orphan = runtime(DEAD_TAG);
		const foreign = runtime(FOREIGN_TAG);
		const { reports, log } = recordingLog();
		await recoverDeadAgents(run, log);
		expect([orphan.exitCode, orphan.signalCode]).toEqual([null, null]);
		expect(existsSync(dir)).toBe(true);

		const died = once(agent, "exit");
		const stopped = once(orphan, "exit");
		agent.kill("SIGKILL");
		await died;
		await recoverDeadAgents(run, log);
		await stopped;
		expect(orphan.signalCode).toBe("SIGKILL");
		expect([foreign.exitCode, foreign.signalCode]).toEqual([null, null]);
		expect(readFileSync(`/proc/${foreign.pid}/cmdline`, "utf8")).toContain(
			FOREIGN_TAG,
		);
		expect(readdirSync(run)).toEqual([]);
		expect(reports).toEqual([]);
	});
});
