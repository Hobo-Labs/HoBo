#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import {
	isWorkspaceContainer,
	isWorkspaceSlot,
	readWorkspaceGlobs,
} from "../lib/workspace-packages.mts";

const PACKAGE_ROOTS = ["packages", "apps", "tools"] as const;

function withoutGitEnvironment(): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
	);
}

function trackedDirectories(root: string): ReadonlySet<string> {
	let listing: string;
	try {
		listing = execFileSync("git", ["ls-files", "-z", "--", ...PACKAGE_ROOTS], {
			cwd: root,
			encoding: "utf8",
			env: withoutGitEnvironment(),
			stdio: ["ignore", "pipe", "ignore"],
		});
	} catch {
		return new Set();
	}
	const dirs = new Set<string>();
	for (const file of listing.split("\0")) {
		const segments = file.split("/");
		for (let length = 1; length < segments.length; length++)
			dirs.add(segments.slice(0, length).join("/"));
	}
	return dirs;
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

export function pruneStrayWorkspacePackages(root = process.cwd()): string[] {
	const globs = readWorkspaceGlobs(root);
	const tracked = trackedDirectories(root);
	const removed: string[] = [];
	const visit = (container: string): void => {
		for (const entry of readdirSync(join(root, container))) {
			const dir = posix.join(container, entry);
			const path = join(root, dir);
			if (!isDirectory(path)) continue;
			if (isWorkspaceContainer(dir, globs)) {
				visit(dir);
				continue;
			}
			if (!isWorkspaceSlot(dir, globs)) continue;
			if (existsSync(join(path, "package.json"))) continue;
			if (tracked.has(dir)) continue;
			rmSync(path, { recursive: true, force: true });
			removed.push(path);
		}
	};
	for (const container of PACKAGE_ROOTS) {
		if (
			isWorkspaceContainer(container, globs) &&
			isDirectory(join(root, container))
		)
			visit(container);
	}
	return removed;
}

const entry = process.argv[1];
if (entry?.endsWith("prune-stray-workspace-packages.mts")) {
	const removed = pruneStrayWorkspacePackages();
	for (const path of removed) console.log(`removed ${path}`);
}
