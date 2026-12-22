import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { sqliteProviderInstallModule } from "@hobo/core/sqlite";

const TS_SOURCE_LOADER = createRequire(import.meta.url).resolve(
	"@hobo/testing-contract-harness/ts-source-loader",
);

const APPEND_CRASHER_SCRIPT = fileURLToPath(
	new URL("./append-crasher.mts", import.meta.url),
);

export function runAppendCrasher(dataDir: string, partialRows: 1 | 2): void {
	const result = spawnSync(
		process.execPath,
		[
			"--experimental-transform-types",
			"--import",
			TS_SOURCE_LOADER,
			"--import",
			sqliteProviderInstallModule(),
			APPEND_CRASHER_SCRIPT,
			dataDir,
			String(partialRows),
		],
		{ encoding: "utf8", timeout: 15000, killSignal: "SIGKILL" },
	);
	if (result.error) throw result.error;
	if (
		result.signal !== "SIGKILL" ||
		result.stdout !==
			`ACKED seq=3\nACKED seq=6\nACKED seq=9\nCRASH rows=${partialRows}\n`
	) {
		throw new Error(
			`append crash probe missed its target (${result.status}, ${result.signal}): ${result.stdout} ${result.stderr}`,
		);
	}
}
