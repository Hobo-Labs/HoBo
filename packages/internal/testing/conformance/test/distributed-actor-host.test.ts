import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe } from "vitest";
import { startActorProcess } from "../src/actor-process.js";
import { distributedActorHostSuite } from "../src/suites/runtime-authoring/distributed-actor-host.js";

const LEASE_TTL_MS = 1_000;
const TS_SOURCE_LOADER = createRequire(import.meta.url).resolve(
	"@hobo/testing-contract-harness/ts-source-loader",
);

describe("actor processes sharing one SQLite file", () => {
	distributedActorHostSuite(
		async () => {
			const directory = await mkdtemp(join(tmpdir(), "hobo-actor-process-"));
			return {
				leaseTtlMs: LEASE_TTL_MS,
				recoveryMs: 5_000,
				startProcess: () =>
					startActorProcess({
						modulePath: fileURLToPath(
							new URL("./fixtures/sqlite-actor-process.ts", import.meta.url),
						),
						args: [join(directory, "actors.sqlite"), String(LEASE_TTL_MS)],
						execArgv: [
							"--experimental-transform-types",
							"--no-warnings",
							"--import",
							TS_SOURCE_LOADER,
						],
					}),
				stop: () => rm(directory, { recursive: true, force: true }),
			};
		},
		{ timeoutMs: 30_000 },
	);
});
