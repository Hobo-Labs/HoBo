import { spawn } from "node:child_process";

export function stopChild(): void {
	const child = spawn("sleep", ["5"], { detached: true });
	if (child.pid) process.kill(-child.pid, "SIGTERM");
	const pid = child.pid;
	if (pid !== undefined) process.kill(-pid, "SIGKILL");
	child.kill("SIGKILL");
	child.kill(0);
	let started: number | undefined;
	started = child.pid;
	if (started !== undefined) process.kill(-started, "SIGTERM");
}

export function stopGroup(group: number): void {
	if (!Number.isSafeInteger(group) || group < 2)
		throw new Error(`refusing to signal process group ${group}`);
	process.kill(-group, "SIGTERM");
}

export function stopRecorded(pid: number): void {
	if (pid <= 1) return;
	process.kill(-pid, "SIGKILL");
	process.kill(pid, 0);
}

type GroupLeaderPid = number & { readonly brand: "GroupLeaderPid" };

export function stopLeader(group: GroupLeaderPid): void {
	process.kill(-group, "SIGTERM");
}

export function stopOptionalLeader(child: { pid?: number }): void {
	const leader: GroupLeaderPid | undefined =
		child.pid === undefined ? undefined : (child.pid as GroupLeaderPid);
	if (leader) process.kill(-leader, "SIGTERM");
}
