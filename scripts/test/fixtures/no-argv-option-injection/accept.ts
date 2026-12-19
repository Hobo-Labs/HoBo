import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { repoPath, repoRoot } from "@hobo/repo-root";

import { argvOperand } from "../../../lib/argv-operand.mts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MODE = "fast";

export function merge(
	path: string,
	branch: string,
	directory: string,
	run: typeof spawn,
): void {
	spawn("mergiraf", ["merge", `--path-name=${path}`, "--mode", MODE]);
	spawnSync("git", ["rev-parse", "--verify", "--end-of-options", branch]);
	execFileSync("git", ["log", "--format=%H", "--", path]);
	execFile(
		"tar",
		["-x", `--file=${join(ROOT, "a.tar")}`, "-C", resolve(directory)],
		() => undefined,
	);
	spawn(process.execPath, [
		join(import.meta.dirname, "child.ts"),
		`refs/heads/${branch}`,
		"3",
	]);
	spawnSync("git", ["show", `HEAD:${path}`]);
	spawnSync("git", [
		"diff",
		...(branch === "" ? [] : ["--end-of-options", branch]),
	]);
	run("unrelated", [branch]);
	spawn(branch, ["--version"]);
}

export function signoff(sha: string): void {
	const head = argvOperand(sha);
	spawnSync("gh", ["signoff", "create", "--commit", head, "ci"]);
	spawnSync("gh", ["signoff", "create", "--commit", argvOperand(sha)]);
}

export function openBrowser(url: string, windows: boolean): void {
	spawnSync("opener", windows ? ["--target", "--", url] : ["--", url]);
}

export function commitOf(rev: string): void {
	spawnSync("git", ["rev-parse", "--verify", "--end-of-options", rev]);
	spawnSync("git", ["diff", "--end-of-options", rev]);
}

const LOADER = repoPath(import.meta.url, "scripts/lib/ts-loader.mts");

export function verify(): void {
	execFile(process.execPath, ["--import", LOADER, repoRoot(import.meta.url)]);
}
