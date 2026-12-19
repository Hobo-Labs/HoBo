import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const WORKSPACE_MARKER = "pnpm-workspace.yaml";

function startDirectory(from: string | URL): string {
	const text = from instanceof URL ? from.href : from;
	if (!text.startsWith("file:")) return resolve(text);
	const path = fileURLToPath(text);
	return existsSync(join(path, WORKSPACE_MARKER)) || text.endsWith("/")
		? path
		: dirname(path);
}

export function repoRoot(from: string | URL): string {
	const start = startDirectory(from);
	for (let current = start; ; current = dirname(current)) {
		if (existsSync(join(current, WORKSPACE_MARKER))) return current;
		if (dirname(current) === current)
			throw new Error(
				`no ${WORKSPACE_MARKER} above ${start}: repoRoot must start inside the HoBo checkout`,
			);
	}
}

export function repoPath(from: string | URL, ...segments: string[]): string {
	return join(repoRoot(from), ...segments);
}
