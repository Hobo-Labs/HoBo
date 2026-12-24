import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startActorProcess } from "@hobo/testing-conformance/actor-process";
import { distributedActorHostSuite } from "@hobo/testing-conformance/runtime-authoring";
import { describe } from "vitest";
import { assertRivetEngineSupported } from "../src/load-rivetkit.js";
import { startIsolatedRivetEngine } from "./fixtures/isolated-rivet-engine.mts";
import { assertRivetLiveEngineLane } from "./support/live-fixture.js";

const LEASE_TTL_MS = 4_000;
const ACTOR_PROCESSES = 12;
const TS_SOURCE_LOADER = createRequire(import.meta.url).resolve(
	"@hobo/testing-contract-harness/ts-source-loader",
);

async function openRivetDeployment() {
	assertRivetLiveEngineLane();
	assertRivetEngineSupported();
	const directory = await mkdtemp(join(tmpdir(), "hobo-rivet-process-"));
	const engine = await startIsolatedRivetEngine(ACTOR_PROCESSES, directory, {
		node_lost_threshold: 3_000,
		node_update_ping_interval: 1_000,
	});
	const signingKey = generateKeyPairSync("ed25519")
		.privateKey.export({ format: "der", type: "pkcs8" })
		.toString("base64");
	const httpPorts = [...engine.httpPorts];
	return {
		engine,
		leaseTtlMs: LEASE_TTL_MS,
		recoveryMs: 60_000,
		startProcess: () =>
			startActorProcess({
				modulePath: fileURLToPath(
					new URL("./fixtures/rivet-actor-process.mts", import.meta.url),
				),
				args: [
					engine.publicUrl,
					engine.token,
					String(httpPorts.pop()),
					signingKey,
					String(LEASE_TTL_MS),
				],
				execArgv: [
					"--experimental-transform-types",
					"--no-warnings",
					"--import",
					TS_SOURCE_LOADER,
				],
			}),
		async stop() {
			await engine.stop();
			await rm(directory, { recursive: true, force: true });
		},
	};
}

describe("the Rivet distributed journal on a self-hosted engine", () => {
	distributedActorHostSuite(openRivetDeployment, {
		timeoutMs: 120_000,
		crashBackend: ({ engine }) => engine.crash(),
	});
});
