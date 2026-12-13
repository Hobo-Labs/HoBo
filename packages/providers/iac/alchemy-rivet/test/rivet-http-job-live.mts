import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import {
	createRivetJobActor,
	type RivetJobTransport,
} from "@hobo/runtime-rivet";
import * as Provider from "alchemy/Provider";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { setup } from "rivetkit";
import { setupTest } from "rivetkit/test";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { createRivetHttpJobApplication } from "../src/rivet-http-job.js";
import { createRivetHttpJobMappers } from "../src/rivet-http-job-mapper.js";
import { waitForHttpReady } from "./wait-for-http-ready.mjs";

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
let runCount = 0;
const job = createRivetJobActor({
	actorName: "jobs",
	semanticDigest: `sha256:${"a".repeat(64)}`,
	maxAttempts: 4,
	maxInFlight: 8,
	authorize: () => true,
	verifyRun: () => true,
	run: (_context, request) => {
		if (
			request.attemptId !== "attempt_1234567890123456" ||
			request.payload[0] !== 7
		)
			throw new Error("incorrect job delivery");
		runCount++;
	},
});
let invokeJob: RivetJobTransport["submit"] = async () => {
	throw new Error("job client is not ready");
};
const transport = {
	submit: (input: Parameters<RivetJobTransport["submit"]>[0]) =>
		invokeJob(input),
};
const application = createRivetHttpJobApplication({
	actorName: "web",
	job,
	transport,
	verifyScope: () => true,
	authorizeHttp: () => true,
	verifyJob: () => true,
	maxInFlight: 2,
	timeoutMs: 10_000,
	application: (_port, wit) => async (request) =>
		Response.json(
			await wit.submit({
				attemptId: "attempt_1234567890123456",
				payload: new Uint8Array([request.url.includes("conflict") ? 8 : 7]),
			}),
		),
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
		use: { jobs: job.actor, web: application.http.actor },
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
		await waitForHttpReady(publicUrl, engine.child);
		const sourceDigest = `sha256:${"a".repeat(64)}`;
		const source = {
			main: "/src/app-main.ts",
			resourceName: "web",
			actorName: "web",
			kind: "web",
			sourceDigest,
			sourceFence: {
				sourceDigest,
				environmentDigest: job.semanticDigest,
				proofRef: "host:jobs",
				verify: () => true,
			},
			registry,
			binding: application.http,
			verifySource: () => true,
		};
		const mapper = createRivetHttpJobMappers({
			bindleName: "shop",
			application,
			source,
			poolDigest: `sha256:${"b".repeat(64)}`,
			isolationDigest: `sha256:${"c".repeat(64)}`,
			poolHost: {
				deployExternal: () => Effect.void,
				deployDockerfile: () => Effect.void,
				deployCrate: () => Effect.void,
			},
			verifyPool: () => true,
		});
		const providers = Layer.effect(
			Providers,
			Provider.collection([DurableObjectResource]),
		).pipe(
			Layer.provide(
				Provider.succeed(DurableObjectResource, {
					reconcile: () =>
						Effect.succeed({
							name: "web",
							pool: "pool",
							endpoint: publicUrl,
							namespace: "test",
							token: undefined,
						}),
					delete: () => Effect.void,
				}),
			),
		);
		const definition = bindle("shop", (b) => {
			const jobs = b
				.job()
				.with(sessionReplay({ enabled: false }))
				.allow("submit");
			return {
				jobs,
				web: b
					.web(application.http.entrypoint)
					.with(sessionReplay({ enabled: false }))
					.dependsOn(jobs),
			};
		});
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(definition, mapper, {
				assessRequirements: () => ({ status: "supported" }),
			}).pipe(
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
			mapped.resources[0]?.Type !== "Rivet.DurableObject" ||
			mapped.primary.jobs !== mapped.primary.web
		)
			throw new Error("incorrect Alchemy application job mapping");

		const { client } = await setupTest(
			{
				onTestFinished(callback) {
					callbacks.push(callback);
				},
			},
			registry,
		);
		invokeJob = (input) => client.jobs.getOrCreate(["test"]).submit(input);
		const web = client.web.getOrCreate(["test"]);
		const first = await (await web.fetch("/")).json();
		if (first.tag !== "accepted")
			throw new Error(
				`application job submission failed: ${JSON.stringify(first)}`,
			);
		const duplicate = await (await web.fetch("/")).json();
		if (
			duplicate.tag !== "accepted" ||
			duplicate.val.receipt !== first.val.receipt
		)
			throw new Error(
				`application job replay failed: ${JSON.stringify(duplicate)}`,
			);
		const conflict = await (await web.fetch("/conflict")).json();
		if (conflict.tag !== "rejected" || conflict.val !== "invalid-argument")
			throw new Error(
				`application job conflict failed: ${JSON.stringify(conflict)}`,
			);
		const deadline = Date.now() + 20_000;
		while (runCount === 0 && Date.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 100));
		if (runCount !== 1)
			throw new Error(`native job handler ran ${runCount} times`);
	} catch (error) {
		failure = error;
	} finally {
		for (const callback of callbacks) await callback();
		await registry.shutdown();
		await stopEngine();
	}
	if (failure === undefined) {
		process.stdout.write("rivet-alchemy-composed-job-live-ok");
		break;
	}
	const retryable = String(failure).includes("EADDRINUSE");
	if (!retryable || attempt === MAX_ATTEMPTS) {
		process.stderr.write(`Rivet engine log:\n${engineLog}\n`);
		throw failure;
	}
}
