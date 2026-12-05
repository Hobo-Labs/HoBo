import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { DURABLE_QUEUE_MAX_LIMITS } from "@hobo/core";
import { createRivetDurableQueueActor } from "@hobo/runtime-rivet";
import { setup } from "rivetkit";
import { setupTest } from "rivetkit/test";
import { createRivetHttpWitQueueApplication } from "../src/rivet-http-wit-queue.ts";

const require = createRequire(import.meta.url);
const rivetRequire = createRequire(require.resolve("rivetkit"));
const { getEnginePath } = rivetRequire("@rivetkit/engine-cli");
const reservePort = () =>
	new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () =>
			resolve([server.address().port, server]),
		);
	});
const ports = await Promise.all(Array.from({ length: 4 }, reservePort));
const [enginePort, peerPort, metricsPort, httpPort] = ports.map(
	([port]) => port,
);
for (const [, server] of ports)
	await new Promise((resolve) => server.close(resolve));

const token = "local-test-token";
const logDirectory = join(process.cwd(), "log");
const objects = join(process.cwd(), "objects");
await mkdir(logDirectory);
await mkdir(objects);
const publicUrl = `http://127.0.0.1:${enginePort}`;
const config = {
	auth: { admin_token: token },
	guard: { host: "127.0.0.1", port: enginePort },
	api_peer: { host: "127.0.0.1", port: peerPort },
	metrics: { host: "127.0.0.1", port: metricsPort },
	topology: {
		datacenter_label: 1,
		datacenters: {
			default: {
				datacenter_label: 1,
				is_leader: true,
				public_url: publicUrl,
				peer_url: `http://127.0.0.1:${peerPort}`,
			},
		},
	},
	storage: {
		log_directory: logDirectory,
		auto_provision_partitions: 1,
		balancing: { enabled: false },
		log_shard: {
			max_disk_bytes: 268435456,
			segment_bytes: 16777216,
			preallocate_segments: 1,
		},
		cold_store: { disk_cache_bytes: 0 },
		write_to_cold_after_ms: 500,
		stop_timeout_ms: 1500,
		stop_teardown_ms: 1000,
	},
	object_storage: { primary: { file_system: { path: objects } } },
	telemetry: { enabled: false },
	runtime: {
		worker_shutdown_duration: 1,
		guard_shutdown_duration: 1,
		force_shutdown_duration: 5,
	},
};
const configFile = join(process.cwd(), "engine.json");
await writeFile(configFile, JSON.stringify(config));
const engine = spawn(getEnginePath(), ["--config", configFile], {
	stdio: ["ignore", "pipe", "pipe"],
});
let engineLog = "";
for (const stream of [engine.stdout, engine.stderr]) {
	stream.on("data", (chunk) => {
		engineLog = (engineLog + chunk).slice(-12000);
	});
}
const engineDone = once(engine, "exit");

const callbacks = [];
const limits = {
	...DURABLE_QUEUE_MAX_LIMITS,
	payloadBytes: 64,
	retainedMessages: 4,
	retainedReceipts: 20,
};
const queue = createRivetDurableQueueActor({
	actorName: "jobs",
	queueKey: "jobs",
	semanticDigest: `sha256:${"a".repeat(64)}`,
	allow: ["enqueue"],
	limits,
	now: Date.now,
	maxInFlight: 2,
	timeoutMs: 5000,
	authorize: ({ actorKey }) => actorKey[0] === "tenant-a",
});
let runningClient;
const handle = () => runningClient.jobs.getOrCreate(["tenant-a", "jobs"]);
const transport = {
	limits: () => handle().limits(),
	enqueue: (input) => handle().enqueue(input),
	dequeue: (input) => handle().dequeue(input),
	complete: (input) => handle().complete(input),
	release: (input) => handle().release(input),
	extendLease: (input) => handle().extendLease(input),
};
let scopeValid = true;
const app = createRivetHttpWitQueueApplication({
	actorName: "web",
	queue,
	transport,
	now: Date.now,
	maxInFlight: 2,
	timeoutMs: 5000,
	verifyScope: (claim) =>
		scopeValid && claim.queue === queue && claim.transport === transport,
	authorizeHttp: ({ actorKey }) => actorKey[0] === "tenant-a",
	authorizeQueue: () => true,
	application: (host) => async () => {
		const expiresAtMs = Date.now() + 60_000;
		const result = await host.enqueue({
			operation: {
				id: `v1.${expiresAtMs}.abcdefghijklmn01`,
				expiresAtMs: BigInt(expiresAtMs),
			},
			message: {
				idempotencyKey: "job",
				body: new Uint8Array([0, 255, 7]),
				attributes: [{ key: "kind", value: "example" }],
			},
		});
		return Response.json(result);
	},
});
const registry = setup({
	use: { jobs: queue.actor, web: app.http.actor },
	noWelcome: true,
	endpoint: publicUrl,
	token,
	startEngine: false,
	httpHost: "127.0.0.1",
	httpPort,
	shutdown: { gracePeriodMs: 2000, disableSignalHandlers: true },
});
try {
	const { client } = await setupTest(
		{
			onTestFinished(callback) {
				callbacks.push(callback);
			},
		},
		registry,
	);
	runningClient = client;
	const web = client.web.getOrCreate(["tenant-a"]);
	const response = await web.fetch("/");
	if (response.status !== 200 || (await response.json()).tag !== "committed")
		throw new Error("HTTP application did not enqueue through the Rivet queue");
	const denied = await client.web.getOrCreate(["tenant-b"]).fetch("/");
	if (denied.status !== 403)
		throw new Error("HTTP actor accepted another tenant");
	const expiresAtMs = Date.now() + 60_000;
	const outcome = await app.host.dequeue({
		operation: {
			id: `v1.${expiresAtMs}.abcdefghijklmn02`,
			expiresAtMs: BigInt(expiresAtMs),
		},
		maxMessages: 1,
		visibilityTimeoutMs: 100n,
	});
	if (outcome.tag !== "unknown")
		throw new Error("enqueue-only application could dequeue");
	scopeValid = false;
	const revoked = await web.fetch("/");
	if (revoked.status === 200)
		throw new Error("revoked queue scope remained available");
	process.stdout.write("rivet-http-wit-queue-live-ok");
} catch (error) {
	process.stderr.write(`Rivet engine log:\n${engineLog}\n`);
	throw error;
} finally {
	for (const callback of callbacks) await callback();
	await registry.shutdown();
	if (engine.exitCode === null && engine.signalCode === null)
		engine.kill("SIGTERM");
	const timer = setTimeout(() => engine.kill("SIGKILL"), 5000);
	await engineDone;
	clearTimeout(timer);
}
