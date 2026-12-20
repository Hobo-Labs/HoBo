import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function merge(
	path: string,
	branch: string,
	directory: string,
	count: number,
): Promise<void> {
	spawn("mergiraf", ["merge", "--path-name", path]);
	spawnSync("git", ["rev-parse", branch]);
	execFileSync("git", ["-C", directory, "status"]);
	await run("tar", ["-x", "-f", join(directory, "a.tar")]);
	const args = ["log", `${branch}^{commit}`];
	spawnSync("git", args);
	spawnSync("sleep", [String(count)]);
	spawnSync("git", [
		"diff",
		...(directory === "" ? [] : ["--stat", directory]),
	]);
	spawn("docker", ["rm", "-f", branch, "--", path]);
}

function argvOperand(value: string): string {
	return value;
}

export function signoff(head: string): void {
	spawn("gh", ["signoff", "create", "--commit", argvOperand(head)]);
}

export function openBrowser(url: string, windows: boolean): void {
	spawn(
		windows ? "rundll32" : "xdg-open",
		windows ? ["url.dll,FileProtocolHandler", url] : [url],
	);
}

export function commitOf(rev: string): void {
	spawnSync("git", ["rev-parse", "--end-of-options", rev]);
}

function repoPath(segment: string): string {
	return segment;
}

export function verifyFrom(segment: string): void {
	execFile(process.execPath, ["--import", repoPath(segment)]);
}
