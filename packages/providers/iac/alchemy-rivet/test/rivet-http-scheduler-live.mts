import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import {
	instantiateSchedulerAsync,
	SCHEDULER_WIT_INTERFACE,
	type SchedulerAsyncImports,
} from "@hobo/runtime-core/scheduler-wit-host";
import {
	createRivetSchedulerActor,
	type RivetSchedulerTransport,
} from "@hobo/runtime-rivet";
import * as Provider from "alchemy/Provider";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { setup } from "rivetkit";
import { setupTest } from "rivetkit/test";
import type { TestContext } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { createRivetHttpSchedulerApplication } from "../src/rivet-http-scheduler.js";
import { createRivetHttpSchedulerMappers } from "../src/rivet-http-scheduler-mapper.js";

const require = createRequire(import.meta.url);
const witRoot = fileURLToPath(
	new URL("../../../../runtime/wit/", import.meta.url),
);
const requireFromWit = createRequire(join(witRoot, "package.json"));
const { componentize } = await import(
	pathToFileURL(requireFromWit.resolve("componentize-qjs")).href
);
const { transpile, writeFiles } = await import(
	pathToFileURL(requireFromWit.resolve("@bytecodealliance/jco-transpile")).href
);
const witSource = await readFile(
	join(witRoot, "wit/deps/hobo-scheduler/hobo-scheduler.wit"),
	"utf8",
);
const witPath = join(process.cwd(), "scheduler-probe.wit");
await writeFile(
	witPath,
	`${witSource}\nworld bridge-test { import scheduler; export run: async func() -> string; }\n`,
);
const guest = `import { every } from '${SCHEDULER_WIT_INTERFACE}';
export async function run() {
 const result = await every({ scheduleId: 'nightly', everyMs: 5000n });
 return result.tag === 'ok' ? result.tag + ':' + result.val.deduped : result.tag;
}`;
const built = await componentize({
	witPath,
	jsSource: guest,
	world: "bridge-test",
	stubWasi: true,
});
const binary = join(process.cwd(), "scheduler-probe.wasm");
const compiledDir = join(process.cwd(), "scheduler-component");
await writeFile(binary, built.component);
const compiled = await transpile(binary, {
	name: "probe",
	instantiation: "async",
	asyncMode: "jspi",
	asyncImports: [`${SCHEDULER_WIT_INTERFACE}#every`],
	asyncExports: ["run"],
	wasiShim: false,
});
await writeFiles(compiled.files, { baseDir: compiledDir });
const { instantiate } = await import(
	pathToFileURL(join(compiledDir, "probe.js")).href
);
const factory = (imports: SchedulerAsyncImports) =>
	instantiate(
		async (name: string) =>
			WebAssembly.compile(await readFile(join(compiledDir, name))),
		imports,
	);
const digest = `sha256:${createHash("sha256").update(built.component).digest("hex")}`;
const component = {
	digest,
	imports: [SCHEDULER_WIT_INTERFACE],
	instantiate: factory,
};
const rivetRequire = createRequire(require.resolve("rivetkit"));
const { getEnginePath } = rivetRequire("@rivetkit/engine-cli");

const reservePort = () =>
	new Promise<readonly [number, Server]>((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			// oxlint-disable-next-line anti-slop/no-runtime-typeof
			if (address === null || typeof address === "string") {
				server.close();
				reject(new Error("could not reserve a TCP port"));
				return;
			}
			resolve([address.port, server]);
		});
	});

const MAX_ATTEMPTS = 3;
const token = "local-test-token";
let fireCount = 0;
const calendarHour = (new Date().getUTCHours() + 12) % 24;
const scheduler = createRivetSchedulerActor({
	actorName: "scheduler",
	semanticDigest: `sha256:${"a".repeat(64)}`,
	maxSchedules: 5,
	maxInFlight: 8,
	authorize: () => true,
	verifyFire: () => true,
	onFire: (_context, id, fire) => {
		if (fire.name !== `hobo:${id}`)
			throw new Error("incorrect scheduled delivery");
		if (id === "nightly") fireCount++;
	},
});

let invokeScheduler: RivetSchedulerTransport["every"] = async () => {
	throw new Error("scheduler client is not ready");
};
let invokeCron: RivetSchedulerTransport["cron"] = async () => {
	throw new Error("scheduler client is not ready");
};
const transport = {
	cron: (input: Parameters<RivetSchedulerTransport["cron"]>[0]) =>
		invokeCron(input),
	every: (input: Parameters<RivetSchedulerTransport["every"]>[0]) =>
		invokeScheduler(input),
};
const application = createRivetHttpSchedulerApplication({
	actorName: "web",
	scheduler,
	transport,
	verifyScope: () => true,
	authorizeHttp: () => true,
	verifySchedule: () => true,
	maxInFlight: 2,
	timeoutMs: 10_000,
	application: (_port, wit) => async (request) => {
		if (request.url.includes("component")) {
			const started = await instantiateSchedulerAsync(wit, {
				component,
				verify: (candidate, selected) =>
					candidate.digest === digest &&
					candidate.instantiate === factory &&
					selected === wit,
			});
			if (started.status !== "started")
				throw new Error(`scheduler component startup: ${started.status}`);
			return new Response(await started.value.run());
		}
		if (request.url.includes("cron")) {
			const weekly = request.url.includes("weekly");
			const stepped = request.url.includes("stepped");
			const impossible = request.url.includes("impossible");
			const range = request.url.includes("range");
			let schedule = { scheduleId: "daily", expr: "0 3 * * *" };
			if (weekly)
				schedule = { scheduleId: "weekly", expr: `0 ${calendarHour} * * MON` };
			else if (stepped)
				schedule = { scheduleId: "stepped", expr: `0 ${calendarHour} * * */2` };
			else if (range)
				schedule = {
					scheduleId: "range",
					expr: `0 ${calendarHour} * * MON-FRI`,
				};
			else if (impossible)
				schedule = { scheduleId: "impossible", expr: "0 3 30 2 *" };
			const cron = await wit.cron(schedule);
			return Response.json(
				cron.tag === "ok" ? { tag: cron.tag, deduped: cron.val.deduped } : cron,
			);
		}
		const everyMs = request.url.includes("conflict") ? 6000n : 5000n;
		const result = await wit.every({ scheduleId: "nightly", everyMs });
		return Response.json(
			result.tag === "ok"
				? { tag: result.tag, deduped: result.val.deduped }
				: result,
		);
	},
});

for (let attempt = 1; ; attempt++) {
	const ports = await Promise.all(Array.from({ length: 4 }, reservePort));
	const [enginePort, peerPort, metricsPort, httpPort] = ports.map(
		([port]) => port,
	);
	if (
		enginePort === undefined ||
		peerPort === undefined ||
		metricsPort === undefined ||
		httpPort === undefined
	)
		throw new Error("could not reserve all engine ports");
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
	const callbacks: Array<Parameters<TestContext["onTestFinished"]>[0]> = [];
	const context = {
		onTestFinished(callback: Parameters<TestContext["onTestFinished"]>[0]) {
			callbacks.push(callback);
		},
	} as TestContext;
	const registry = setup({
		use: { scheduler: scheduler.actor, web: application.http.actor },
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
			main: "/src/app-main.ts",
			resourceName: "web",
			actorName: "web",
			kind: "web" as const,
			sourceDigest,
			sourceFence: {
				sourceDigest,
				environmentDigest: scheduler.semanticDigest,
				proofRef: "host:scheduler",
				verify: () => true,
			},
			registry,
			binding: application.http,
			verifySource: () => true,
		};
		const mapper = createRivetHttpSchedulerMappers({
			bindleName: "shop",
			application,
			source,
			poolDigest: `sha256:${"b".repeat(64)}`,
			isolationDigest: `sha256:${"c".repeat(64)}`,
			poolHost: {
				deployExternal: () => Effect.void,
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
			const clock = b.schedule();
			return {
				scheduler: clock,
				web: b
					.web(application.http.entrypoint)
					.with(sessionReplay({ enabled: false }))
					.dependsOn(clock),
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
			mapped.primary.scheduler !== mapped.primary.web
		)
			throw new Error("incorrect Alchemy application schedule mapping");

		const { client } = await setupTest(context, registry);
		invokeScheduler = (input) =>
			client.scheduler.getOrCreate(["test"]).every(input);
		invokeCron = (input) => client.scheduler.getOrCreate(["test"]).cron(input);
		const web = client.web.getOrCreate(["test"]);
		const first = await (await web.fetch("/")).json();
		if (first.tag !== "ok" || first.deduped)
			throw new Error(
				`application scheduler registration failed: ${JSON.stringify(first)}`,
			);
		const duplicate = await (await web.fetch("/")).json();
		if (duplicate.tag !== "ok" || !duplicate.deduped)
			throw new Error(
				`application scheduler deduplication failed: ${JSON.stringify(duplicate)}`,
			);
		const cron = await (await web.fetch("/cron")).json();
		const cronDuplicate = await (await web.fetch("/cron")).json();
		if (
			cron.tag !== "ok" ||
			cron.deduped ||
			cronDuplicate.tag !== "ok" ||
			!cronDuplicate.deduped
		)
			throw new Error(
				`application cron registration failed: ${JSON.stringify({ cron, cronDuplicate })}`,
			);
		const weekly = await (await web.fetch("/cron-weekly")).json();
		if (weekly.tag !== "ok" || weekly.deduped)
			throw new Error(
				`application weekday registration failed: ${JSON.stringify(weekly)}`,
			);
		const stepped = await (await web.fetch("/cron-stepped")).json();
		if (stepped.tag !== "ok" || stepped.deduped)
			throw new Error(
				`application stepped weekday failed: ${JSON.stringify(stepped)}`,
			);
		const impossible = await (await web.fetch("/cron-impossible")).json();
		if (impossible.tag !== "denied" || impossible.val !== "unsupported")
			throw new Error(
				`application invalid calendar was not denied: ${JSON.stringify(impossible)}`,
			);
		const range = await (await web.fetch("/cron-range")).json();
		const rangeDuplicate = await (await web.fetch("/cron-range")).json();
		if (
			range.tag !== "ok" ||
			range.deduped ||
			rangeDuplicate.tag !== "ok" ||
			!rangeDuplicate.deduped
		)
			throw new Error(
				`application weekday range failed: ${JSON.stringify({ range, rangeDuplicate })}`,
			);
		const componentResult = await (await web.fetch("/component")).text();
		if (componentResult !== "ok:true")
			throw new Error(`scheduler component result: ${componentResult}`);
		const conflict = await (await web.fetch("/conflict")).json();
		if (conflict.tag !== "denied" || conflict.val !== "conflict")
			throw new Error(
				`application scheduler conflict was not detected: ${JSON.stringify(conflict)}`,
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
		for (const callback of callbacks) await callback(context);
		await registry.shutdown();
		await stopEngine();
	}
	if (failure === undefined) {
		process.stdout.write("rivet-alchemy-composed-scheduler-live-ok");
		break;
	}
	const retryable = String(failure).includes("EADDRINUSE");
	if (!retryable || attempt === MAX_ATTEMPTS) {
		process.stderr.write(`Rivet engine log:\n${engineLog}\n`);
		throw failure;
	}
}
