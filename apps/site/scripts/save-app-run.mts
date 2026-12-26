import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { runFile } from "@hobo/example-try-site/app-catalog.ts";
import {
	formatAppRun,
	type recordAppRun,
} from "@hobo/example-try-site/app-run.ts";
import { repoPath } from "@hobo/repo-root";

export async function saveAppRun(
	from: string,
	app: string,
	run: Awaited<ReturnType<typeof recordAppRun>>,
): Promise<string> {
	const file = repoPath(from, runFile(app, run.target));
	await mkdir(path.dirname(file), { recursive: true });
	await writeFile(file, formatAppRun(run));
	return file;
}
