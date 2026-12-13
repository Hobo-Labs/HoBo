import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import { parseScheduleId } from "@hobo/core";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import {
	createRivetSchedulerActor,
	createRivetSchedulerClient,
} from "@hobo/runtime-rivet";
import * as Provider from "alchemy/Provider";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { setup } from "rivetkit";
import { setupTest } from "rivetkit/test";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { createRivetSchedulerMapper } from "../src/rivet-scheduler-mapper.js";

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

const MAX_ATTEMPTS = 3;
const token = "local-test-token";
let fireCount = 0;
const scheduler = createRivetSchedulerActor({
	actorName: "scheduler",
	semanticDigest: `sha256:${"a".repeat(64)}`,
	maxSchedules: 4,
	maxInFlight: 8,
	authorize: () => true,
	verifyFire: () => true,
	onFire: (_context, id, fire) => {
		if (id !== "nightly" || fire.name !== "hobo:nightly")
			throw new Error("incorrect scheduled delivery");
		fireCount++;
	},
});

for (let attempt = 1; ; attempt++) {
	const ports = await Promise.all(Array.from({ length: 4 }, reservePort));
	const [enginePort, peerPort, metricsPort, httpPort] = ports.map(
		([port]) => port,
	);
	for (const [, server] of ports)
		await new Promise((resolve) => server.close(resolve));

	const logDirectory = join(process.cwd(), `engine-log-${attempt}`);
	const objects = join(process.cwd(), `engine-objects-${attempt}`);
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
	let engineLog = "";
	const startEngine = () => {
		const child = spawn(getEnginePath(), ["--config", configFile], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		for (const stream of [child.stdout, child.stderr]) {
			stream.on("data", (chunk) => {
				engineLog = (engineLog + chunk).slice(-12000);
			});
		}
		const done = once(child, "exit");
		return { child, done };
	};
	const engine = startEngine();
	const stopEngine = async () => {
		if (engine.child.exitCode === null && engine.child.signalCode === null)
			engine.child.kill("SIGTERM");
		const timer = setTimeout(() => engine.child.kill("SIGKILL"), 5000);
		await engine.done;
		clearTimeout(timer);
	};
	const callbacks = [];
	const registry = setup({
		use: { scheduler: scheduler.actor },
		noWelcome: true,
		endpoint: publicUrl,
		token,
		startEngine: false,
		httpHost: "127.0.0.1",
		httpPort,
		shutdown: { gracePeriodMs: 2000, disableSignalHandlers: true },
	});
	let failure: unknown;
	try {
		const sourceDigest = `sha256:${"a".repeat(64)}`;
		const source = {
			main: "/src/scheduler-main.ts",
			resourceName: "scheduler",
			bindleName: "shop",
			sourceDigest,
			sourceFence: {
				sourceDigest,
				environmentDigest: scheduler.semanticDigest,
				proofRef: "host:scheduler",
				verify: () => true,
			},
			poolDigest: `sha256:${"b".repeat(64)}`,
			isolationDigest: `sha256:${"c".repeat(64)}`,
			poolHost: {
				deployExternal: () => Effect.void,
				deployDockerfile: () => Effect.void,
				deployCrate: () => Effect.void,
			},
			registry,
			binding: scheduler,
			verifySource: (claim) =>
				claim.binding === scheduler && claim.registry === registry,
		};
		const providers = Layer.effect(
			Providers,
			Provider.collection([DurableObjectResource]),
		).pipe(
			Layer.provide(
				Provider.succeed(DurableObjectResource, {
					reconcile: () =>
						Effect.succeed({
							name: "scheduler",
							pool: "pool",
							endpoint: publicUrl,
							namespace: "test",
							token: undefined,
						}),
					delete: () => Effect.void,
				}),
			),
		);
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(
				bindle("shop", (b) => ({ scheduler: b.schedule() })),
				{ schedule: createRivetSchedulerMapper(source) },
				{ assessRequirements: () => ({ status: "supported" }) },
			).pipe(
				Effect.provideService(StackContext, {
					name: "Shop",
					stage: "test",
					resources: {},
					bindings: {},
					actions: {},
				}),
				Effect.provide(providers),
			),
		);
		if (
			mapped.resources.length !== 1 ||
			mapped.resources[0]?.Type !== "Rivet.DurableObject"
		)
			throw new Error("incorrect Alchemy schedule mapping");
		const { client } = await setupTest(
			{
				onTestFinished(callback) {
					callbacks.push(callback);
				},
			},
			registry,
		);
		const handle = client.scheduler.getOrCreate(["test"]);
		const schedulerPort = createRivetSchedulerClient({
			binding: scheduler,
			transport: {
				every: (input) => handle.every(input),
				cron: (input) => handle.cron(input),
			},
			maxInFlight: 2,
			timeoutMs: 10_000,
			verify: () => true,
		});
		const id = parseScheduleId("nightly");
		const initial = await schedulerPort.every(id, { everyMs: 5000 });
		if (initial.tag !== "ok" || initial.val.deduped)
			throw new Error(`native registration failed: ${JSON.stringify(initial)}`);
		const duplicate = await schedulerPort.every(id, { everyMs: 5000 });
		if (duplicate.tag !== "ok" || !duplicate.val.deduped)
			throw new Error(
				`native deduplication failed: ${JSON.stringify(duplicate)}`,
			);
		const conflict = await schedulerPort.every(id, { everyMs: 6000 });
		if (conflict.tag !== "denied" || conflict.val !== "conflict")
			throw new Error(`conflict not detected: ${JSON.stringify(conflict)}`);
		if (!schedulerPort.cron) throw new Error("cron capability missing");
		const cronId = parseScheduleId("daily");
		const cron = await schedulerPort.cron(cronId, { expression: "0 3 * * *" });
		if (cron.tag !== "ok" || cron.val.deduped)
			throw new Error(
				`native cron registration failed: ${JSON.stringify(cron)}`,
			);
		const cronDuplicate = await schedulerPort.cron(cronId, {
			expression: "0 3 * * *",
		});
		if (cronDuplicate.tag !== "ok" || !cronDuplicate.val.deduped)
			throw new Error(
				`native cron deduplication failed: ${JSON.stringify(cronDuplicate)}`,
			);
		const crossKind = await schedulerPort.every(cronId, { everyMs: 5000 });
		if (crossKind.tag !== "denied" || crossKind.val !== "conflict")
			throw new Error(
				`cross-kind conflict missing: ${JSON.stringify(crossKind)}`,
			);
		const deadline = Date.now() + 20_000;
		while (fireCount === 0 && Date.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 100));
		if (fireCount === 0)
			throw new Error(
				"native Rivet schedule did not invoke its application handler",
			);
	} catch (error) {
		failure = error;
	} finally {
		for (const callback of callbacks) await callback();
		await registry.shutdown();
		await stopEngine();
	}
	if (failure === undefined) {
		process.stdout.write("rivet-alchemy-scheduler-live-ok");
		break;
	}
	const retryable = String(failure).includes("EADDRINUSE");
	if (!retryable || attempt === MAX_ATTEMPTS) {
		process.stderr.write(`Rivet engine log:\n${engineLog}\n`);
		throw failure;
	}
}
