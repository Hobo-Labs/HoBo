import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startActorProcess } from "@hobo/testing-conformance/actor-process";
import { distributedActorHostSuite } from "@hobo/testing-conformance/runtime-authoring";
import { describe } from "vitest";

const LEASE_TTL_MS = 2_000;
const TS_SOURCE_LOADER = createRequire(import.meta.url).resolve(
	"@hobo/testing-contract-harness/ts-source-loader",
);

describe("Rivet local-sqlite actor hosts sharing one journal file", () => {
	distributedActorHostSuite(
		async () => {
			const directory = await mkdtemp(join(tmpdir(), "hobo-rivet-shared-"));
			return {
				leaseTtlMs: LEASE_TTL_MS,
				recoveryMs: 5_000,
				startProcess: () =>
					startActorProcess({
						modulePath: fileURLToPath(
							new URL(
								"./fixtures/rivet-local-actor-process.ts",
								import.meta.url,
							),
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
