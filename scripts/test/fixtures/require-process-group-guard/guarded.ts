import { spawn } from "node:child_process";

export function stopChild(): void {
	const child = spawn("sleep", ["5"], { detached: true });
	if (child.pid) process.kill(-child.pid, "SIGTERM");
	const pid = child.pid;
	if (pid !== undefined) process.kill(-pid, "SIGKILL");
	child.kill("SIGKILL");
	child.kill(0);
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
