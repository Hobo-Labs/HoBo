import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { sqliteProviderInstallModule } from "@hobo/core/sqlite";

const TS_SOURCE_LOADER = createRequire(import.meta.url).resolve(
	"@hobo/testing-contract-harness/ts-source-loader",
);

const APPEND_CRASHER_SCRIPT = fileURLToPath(
	new URL("./append-crasher.mts", import.meta.url),
);

const ACKED_BEFORE_KILL = 3;

export function runAppendCrasher(dataDir: string): Promise<number[]> {
	return new Promise((resolve, reject) => {
		const child = spawn(
			process.execPath,
			[
				"--experimental-transform-types",
				"--import",
				TS_SOURCE_LOADER,
				"--import",
				sqliteProviderInstallModule(),
				APPEND_CRASHER_SCRIPT,
				dataDir,
			],
			{
				stdio: ["ignore", "pipe", "inherit"],
			},
		);
		const acked: number[] = [];
		let buffer = "";

		child.stdout.on("data", (chunk: Buffer) => {
			buffer += chunk.toString("utf8");
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				const match = /^ACKED seq=(\d+)$/.exec(line.trim());
				if (match) {
					acked.push(Number(match[1]));
					if (acked.length >= ACKED_BEFORE_KILL) {
						child.kill("SIGKILL");
					}
				}
			}
		});

		child.on("error", reject);
		child.on("close", () => resolve(acked));
	});
}
