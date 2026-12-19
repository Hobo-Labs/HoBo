import { readFileSync } from "node:fs";

export function stopRecorded(file: string): void {
	const pid = Number(readFileSync(file, "utf8"));
	process.kill(-pid, "SIGKILL");
}

export function stopMaybe(child: { readonly pid?: number }): void {
	process.kill(-(child.pid ?? 0), "SIGKILL");
}

export function stopGroup(group: number): void {
	process.kill(-group, "SIGTERM");
}

export function stopOwnGroup(): void {
	process.kill(0, "SIGTERM");
}

export function stopInjected(
	kill: (pid: number, signal: NodeJS.Signals) => void,
	group: number,
): void {
	kill(-group, "SIGTERM");
}

export function stopEach(groups: readonly number[]): void {
	for (let group of groups) process.kill(-group, "SIGTERM");
}

type LeaderPid = number & { readonly brand: "LeaderPid" };

export function stopOtherBrand(group: LeaderPid): void {
	process.kill(-group, "SIGTERM");
}

type GroupLeaderPid = number & { readonly brand: "GroupLeaderPid" };

export function stopWidenedLeader(group: number | GroupLeaderPid): void {
	process.kill(-group, "SIGTERM");
}
