import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function writeTurboWorkspace(cwd: string) {
	const { packageManager } = JSON.parse(
		await readFile(new URL("../../../package.json", import.meta.url), "utf8"),
	);
	await writeFile(
		join(cwd, "package.json"),
		JSON.stringify({ name: "fixture", private: true, packageManager }),
	);
	await writeFile(
		join(cwd, "pnpm-workspace.yaml"),
		"packages:\n  - packages/*\npmOnFail: ignore\nverifyDepsBeforeRun: false\n",
	);
}
