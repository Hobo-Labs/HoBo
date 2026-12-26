import {
	lstatSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	rmSync,
} from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import type { FleetLog } from "@hobo/fleet-core";
import { abandonedDirectories } from "./agent-directory.js";
import { errorCode } from "./error-code.js";

export type RecoveryHost = Readonly<{
	proc: string;
	cgroups: string;
	stopMs: number;
	pollMs: number;
	kill(pid: number): void;
}>;

const REAL_RECOVERY_HOST: RecoveryHost = {
	proc: "/proc",
	cgroups: "/sys/fs/cgroup",
	stopMs: 15_000,
	pollMs: 50,
	kill(pid) {
		process.kill(pid, "SIGKILL");
	},
};

const BUNDLE = /^hobo-([0-9a-f]{20})$/u;
const STATE_ROOT = /^state-(?:runsc|crun|runc)$/u;
const RUNTIME_PROCESS = /^(?:runsc|crun|runc)(?:-[a-z]+)?$/u;
const QUIET_SCANS = 2;

function unlessGone<T>(read: () => T, gone: T): T {
	try {
		return read();
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT" || code === "ESRCH" || code === "ENODEV") return gone;
		throw error;
	}
}

function containerIds(dir: string): readonly string[] {
	return unlessGone(() => readdirSync(dir), []).flatMap((name) => {
		const tag = BUNDLE.exec(name)?.[1];
		return tag === undefined ? [] : [`hobo-${tag}`, `hobofwd-${tag}`];
	});
}

function runtimeProcesses(
	host: RecoveryHost,
	ids: readonly string[],
): readonly number[] {
	return readdirSync(host.proc)
		.filter((name) => /^[1-9][0-9]*$/u.test(name))
		.filter((pid) => {
			const [program = "", ...args] = unlessGone(
				() => readFileSync(join(host.proc, pid, "cmdline"), "utf8"),
				"",
			).split("\0");
			return (
				RUNTIME_PROCESS.test(basename(program)) &&
				args.some((arg) => ids.some((id) => arg.includes(id)))
			);
		})
		.map(Number);
}

function subdirectories(dir: string): readonly string[] {
	return unlessGone(() => readdirSync(dir, { withFileTypes: true }), [])
		.filter((entry) => entry.isDirectory())
		.map((entry) => join(dir, entry.name));
}

function deepestFirst(cgroup: string): readonly string[] {
	return [...subdirectories(cgroup).flatMap(deepestFirst), cgroup];
}

function ownedCgroups(
	host: RecoveryHost,
	ids: readonly string[],
): readonly string[] {
	const names = new Set(ids.flatMap((id) => [id, `hobo-fleet-${id}`]));
	const search = (dir: string): readonly string[] =>
		subdirectories(dir).flatMap((child) =>
			names.has(basename(child)) ? deepestFirst(child) : search(child),
		);
	return search(host.cgroups);
}

function members(cgroup: string): readonly number[] {
	return unlessGone(
		() => readFileSync(join(cgroup, "cgroup.procs"), "utf8"),
		"",
	)
		.split("\n")
		.filter((line) => /^[1-9][0-9]*$/u.test(line))
		.map(Number);
}

async function until(
	host: RecoveryHost,
	what: string,
	deadline: number,
	done: () => boolean,
): Promise<void> {
	while (!done()) {
		if (performance.now() > deadline) throw new Error(what);
		await pause(host.pollMs);
	}
}

async function stopProcesses(
	host: RecoveryHost,
	ids: readonly string[],
	deadline: number,
): Promise<void> {
	let quiet = 0;
	await until(host, "processes of a dead agent still run", deadline, () => {
		const running = new Set([
			...runtimeProcesses(host, ids),
			...ownedCgroups(host, ids).flatMap(members),
		]);
		for (const pid of running) unlessGone(() => host.kill(pid), undefined);
		quiet = running.size === 0 ? quiet + 1 : 0;
		return quiet === QUIET_SCANS;
	});
}

async function removeCgroups(
	host: RecoveryHost,
	ids: readonly string[],
	deadline: number,
): Promise<void> {
	await until(host, "cgroups of a dead agent are still busy", deadline, () => {
		for (const cgroup of ownedCgroups(host, ids))
			try {
				rmdirSync(cgroup);
			} catch (error) {
				const code = errorCode(error);
				if (code !== "ENOENT" && code !== "EBUSY" && code !== "ENOTEMPTY")
					throw error;
			}
		return ownedCgroups(host, ids).length === 0;
	});
}

function removeRuntimeState(run: string, ids: readonly string[]): void {
	for (const root of readdirSync(run).filter((name) => STATE_ROOT.test(name)))
		for (const name of unlessGone(() => readdirSync(join(run, root)), []))
			if (ids.some((id) => name.includes(id)))
				rmSync(join(run, root, name), { recursive: true, force: true });
}

function refuseMountsUnder(host: RecoveryHost, dir: string): void {
	const real = realpathSync(dir);
	const mounted = readFileSync(join(host.proc, "self/mountinfo"), "utf8")
		.split("\n")
		.map((line) =>
			(line.split(" ")[4] ?? "").replace(/\\([0-7]{3})/gu, (_, octal: string) =>
				String.fromCharCode(Number.parseInt(octal, 8)),
			),
		)
		.find((target) => target === real || target.startsWith(`${real}/`));
	if (mounted !== undefined)
		throw new Error(`${mounted} is a mount, so its files may not be HoBo's`);
}

async function reclaim(
	host: RecoveryHost,
	run: string,
	dir: string,
): Promise<void> {
	const ids = containerIds(dir);
	if (ids.length > 0) {
		const deadline = performance.now() + host.stopMs;
		await stopProcesses(host, ids, deadline);
		await removeCgroups(host, ids, deadline);
		removeRuntimeState(run, ids);
	}
	unlessGone(() => refuseMountsUnder(host, dir), undefined);
	rmSync(dir, { recursive: true, force: true });
}

function ownedDirectory(path: string): boolean {
	const stat = unlessGone(() => lstatSync(path), undefined);
	return stat?.isDirectory() === true && stat.uid === process.geteuid?.();
}

export async function recoverDeadAgents(
	run: string,
	log: FleetLog,
	host: RecoveryHost = REAL_RECOVERY_HOST,
): Promise<void> {
	const report = (path: string, reason: string) =>
		log("hobo_fleet_sandbox_unavailable", {
			component: "recovery",
			directory: basename(path),
			reason: reason.slice(0, 300),
		});
	const { dead, unproven } = await abandonedDirectories(run, ownedDirectory);
	for (const { path, reason } of unproven)
		report(path, `its agent may still run: ${reason}`);
	await Promise.all(
		dead.map((dir) =>
			reclaim(host, run, dir).catch((error) => report(dir, String(error))),
		),
	);
}
