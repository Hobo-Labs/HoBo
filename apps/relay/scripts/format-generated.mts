import { execFileSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot } from "@hobo/repo-root";

export async function formatGenerated(
	source: string,
	destination: URL,
): Promise<string> {
	const scratch = await mkdtemp(join(tmpdir(), "hobo-generated-"));
	const path = join(scratch, "source.ts");
	await writeFile(path, source);
	const input = openSync(path, "r");
	try {
		return execFileSync(
			process.execPath,
			[
				createRequire(import.meta.url).resolve("@biomejs/biome/bin/biome"),
				"format",
				`--stdin-file-path=${fileURLToPath(destination)}`,
			],
			{
				cwd: repoRoot(import.meta.url),
				stdio: [input, "pipe", "pipe"],
				encoding: "utf8",
			},
		);
	} finally {
		closeSync(input);
		await rm(scratch, { recursive: true, force: true });
	}
}
