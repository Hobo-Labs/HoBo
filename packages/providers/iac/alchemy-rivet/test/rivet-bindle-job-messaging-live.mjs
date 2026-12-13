import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	DurableObjectProvider,
	DurableObjectResource,
	Providers,
} from "@alchemy.run/rivet";
import { create } from "@bufbuild/protobuf";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import {
	alchemyTarget,
	createAlchemyIacProvider,
} from "@hobo/iac-alchemy/provider";
import { instantiateNamedBindleAsync } from "@hobo/runtime-core/bindle-named-component";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Bundle from "alchemy/Bundle/Bundle";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createClient } from "rivetkit/client";
import {
	BudgetLedgerSnapshotSchema,
	BudgetProviderAccountSchema,
	createIacFinancialServices,
	createSqliteBudgetAdmissionAuthority,
	HostingPolicyProofSchema,
	hostingQuoteDigest,
	IacTargetLiabilityEvidenceSchema,
} from "../../../../economics/broker/src/index.ts";
import { createDirectRoutePort } from "../../../../economics/dispatcher/src/iac-route.ts";
import { createSqliteIacRouteAuthority } from "../../../../economics/dispatcher/src/iac-route-sqlite.ts";
import { rankIacTargets } from "../../../../economics/dispatcher/src/iac-target-routing.ts";
import {
	makeScenario,
	perUnitCharge,
	rehashScenario,
	usage,
	workload,
} from "../../../../economics/pricing/test/fixtures.ts";
import { renderNamedBindleImports } from "../../../../runtime/wit/src/named-bindings.ts";
import { createRivetBindleMessagingMappers } from "../src/rivet-bindle-messaging-mapper.ts";
import { testStateOwnership } from "./route-fixture.ts";

const require = createRequire(import.meta.url);
const rivetRequire = createRequire(require.resolve("rivetkit"));
const { getEnginePath } = rivetRequire("@rivetkit/engine-cli");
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

async function compileNamedJobs() {
	const imports = renderNamedBindleImports([
		{ name: "worker", kind: "job" },
		{ name: "reports", kind: "job" },
	]);
	const witPath = join(process.cwd(), "named-jobs.wit");
	await writeFile(
		witPath,
		`package hobo:rivet-named-test@0.1.0; world app { ${imports} export run: async func() -> string; }`,
	);
	const source = `import { submit as worker } from 'worker';
import { submit as reports } from 'reports';
export async function run() {
 const attemptId = 'attempt_1234567890123456';
 const first = await worker({attemptId,payload:new Uint8Array([7])});
 const second = await reports({attemptId,payload:new Uint8Array([9])});
 return first.tag + ':' + second.tag;
}`;
	const built = await componentize({
		witPath,
		jsSource: source,
		world: "app",
		stubWasi: true,
	});
	const binary = join(process.cwd(), "named-jobs.wasm");
	const output = join(process.cwd(), "named-jobs-component");
	await writeFile(binary, built.component);
	const compiled = await transpile(binary, {
		name: "jobs",
		instantiation: "async",
		asyncMode: "jspi",
		asyncImports: ["worker#submit", "reports#submit"],
		asyncExports: ["run"],
		wasiShim: false,
	});
	if (
		JSON.stringify(compiled.imports.sort()) !==
		JSON.stringify(["reports", "worker"])
	)
		throw new Error("unexpected named job imports");
	await writeFiles(compiled.files, { baseDir: output });
	const { instantiate } = await import(
		pathToFileURL(join(output, "jobs.js")).href
	);
	const factory = (bindings) =>
		instantiate(
			async (name) => WebAssembly.compile(await readFile(join(output, name))),
			bindings,
		);
	return {
		digest: `sha256:${createHash("sha256").update(built.component).digest("hex")}`,
		imports: ["worker", "reports"],
		instantiate: factory,
	};
}

const reservePort = () =>
	new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () =>
			resolve([server.address().port, server]),
		);
	});
const ports = await Promise.all(Array.from({ length: 3 }, reservePort));
const [enginePort, peerPort, metricsPort] = ports.map(([port]) => port);
for (const [, server] of ports)
	await new Promise((resolve) => server.close(resolve));

process.env.HOBO_TEST_TOPIC_EXPIRY = String(Date.now() + 120_000);
const {
	application,
	composition,
	bus,
	deployed,
	registry,
	testRivetToken: token,
} = await import("./fixtures/rivet-bindle-job-messaging-definition.mjs");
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
let runner;
let runnerDone;
let runnerLog = "";
let client;
let budgetAuthority;
let routeAuthority;
try {
	const startupDeadline = Date.now() + 30_000;
	let ready = false;
	while (Date.now() < startupDeadline) {
		if (engine.exitCode !== null || engine.signalCode !== null)
			throw new Error("Rivet engine exited before becoming ready");
		try {
			const response = await fetch(publicUrl, {
				signal: AbortSignal.timeout(500),
			});
			await response.arrayBuffer();
			ready = true;
			break;
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}
	if (!ready)
		throw new Error("Rivet engine did not become ready within 30 seconds");
	const main = fileURLToPath(
		new URL("./fixtures/rivet-bindle-job-messaging-main.mjs", import.meta.url),
	);
	const definition = fileURLToPath(
		new URL(
			"./fixtures/rivet-bindle-job-messaging-definition.mjs",
			import.meta.url,
		),
	);
	const runtime = fileURLToPath(
		new URL(
			"../../../runtime/rivet/dist/durable-topic-actor.js",
			import.meta.url,
		),
	);
	const journal = fileURLToPath(
		new URL(
			"../../../../runtime/core/dist/durable-topic-journal.js",
			import.meta.url,
		),
	);
	const reducer = fileURLToPath(
		new URL(
			"../../../../runtime/core/dist/durable-topic-reducer.js",
			import.meta.url,
		),
	);
	const synchronousResult = fileURLToPath(
		new URL(
			"../../../../runtime/core/dist/synchronous-result.js",
			import.meta.url,
		),
	);
	const topicLog = fileURLToPath(
		new URL(
			"../../../runtime/rivet/dist/durable-topic-log.js",
			import.meta.url,
		),
	);
	const actorSynchronousResult = fileURLToPath(
		new URL(
			"../../../runtime/rivet/dist/synchronous-result.js",
			import.meta.url,
		),
	);
	const queueRuntime = fileURLToPath(
		new URL(
			"../../../runtime/rivet/dist/durable-queue-actor.js",
			import.meta.url,
		),
	);
	const queueHost = fileURLToPath(
		new URL(
			"../../../../runtime/core/dist/bindle-queue-host.js",
			import.meta.url,
		),
	);
	const localQueueHost = fileURLToPath(
		new URL(
			"../../../../runtime/core/dist/durable-queue-host.js",
			import.meta.url,
		),
	);
	const remoteQueueHost = fileURLToPath(
		new URL(
			"../../../../runtime/core/dist/remote-durable-queue-host.js",
			import.meta.url,
		),
	);
	const compositionSource = fileURLToPath(
		new URL("../src/rivet-bindle-messaging.ts", import.meta.url),
	);
	const boundedArray = fileURLToPath(
		new URL("../src/rivet-bounded-array.ts", import.meta.url),
	);
	const jobSources = [
		"../../../runtime/rivet/dist/job-actor.js",
		"../../../runtime/rivet/dist/job-client.js",
		"../../../../runtime/core/dist/bindle-job-host.js",
		"../../../../runtime/core/dist/bindle-job-grants.js",
		"../../../../runtime/core/dist/bindle-resource-grants.js",
		"../../../../runtime/core/dist/job-wit-host.js",
	].map((path) => fileURLToPath(new URL(path, import.meta.url)));
	const hashSources = () => {
		const hash = createHash("sha256");
		for (const path of [
			main,
			definition,
			runtime,
			journal,
			reducer,
			synchronousResult,
			topicLog,
			actorSynchronousResult,
			queueRuntime,
			queueHost,
			localQueueHost,
			remoteQueueHost,
			compositionSource,
			boundedArray,
			...jobSources,
		]) {
			const bytes = readFileSync(path);
			hash.update(`${bytes.length}:`);
			hash.update(bytes);
		}
		return `sha256:${hash.digest("hex")}`;
	};
	const sourceDigest = hashSources();
	let poolMain;
	const poolHost = {
		deployExternal: ({ main: selected }) =>
			Effect.sync(() => {
				poolMain = selected;
			}),
		deployDockerfile: () => Effect.void,
		deployCrate: () => Effect.void,
	};
	const mappers = createRivetBindleMessagingMappers({
		application: composition,
		source: {
			main,
			resourceName: "web",
			kind: process.env.HOBO_TEST_APP_KIND,
			actorName: "web",
			sourceDigest,
			sourceFence: {
				sourceDigest,
				environmentDigest: bus.semanticDigest,
				proofRef: "host:source",
				verify: () => hashSources() === sourceDigest,
			},
			registry,
			binding: application.http,
			verifySource: (claim) =>
				claim.main === main &&
				claim.registry === registry &&
				claim.binding === application.http &&
				hashSources() === sourceDigest,
		},
		poolDigest: `sha256:${"b".repeat(64)}`,
		isolationDigest: `sha256:${"c".repeat(64)}`,
		poolHost,
		verifyPool: () => true,
	});
	let exposureAtReconcile;
	let reconciliations = 0;
	let reconciledResource;
	const providers = Layer.effect(
		Providers,
		Provider.collection([DurableObjectResource]),
	).pipe(
		Layer.provide(
			Provider.effect(
				DurableObjectResource,
				Effect.gen(function* () {
					const actual = yield* Provider.Provider(DurableObjectResource.Type);
					return {
						...actual,
						reconcile: (input) =>
							Effect.gen(function* () {
								reconciliations++;
								const snapshot = budgetAuthority.read("2026-01-02T00:00:00Z");
								exposureAtReconcile = {
									reservedMicros: snapshot.reservedMicros,
									unbounded: snapshot.unboundedExposureCount,
								};
								reconciledResource = yield* actual.reconcile(input);
								return reconciledResource;
							}),
					};
				}),
			).pipe(Layer.provide(DurableObjectProvider())),
		),
	);
	const stack = Stack(
		"Topic",
		{ providers, state: inMemoryState() },
		mapBindleToAlchemy(deployed, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}).pipe(Effect.map(() => ({}))),
	);
	const now = "2026-01-02T00:00:00Z";
	const validUntil = "2026-01-31T23:59:59Z";
	const scenario = makeScenario({
		charges: [perUnitCharge("runtime", "minute", "0.25")],
		candidate: [workload("agreement-a", [usage("minute", "4", "minute")])],
	});
	const product = scenario.catalog?.products[0];
	const agreement = scenario.state?.agreements[0];
	const candidate = scenario.candidate[0];
	if (!product || !agreement || !candidate)
		throw new Error("pricing fixture incomplete");
	product.id = "actor";
	product.providerId = "fixture-host";
	agreement.productId = "actor";
	candidate.productRef = "actor";
	rehashScenario(scenario);
	budgetAuthority = createSqliteBudgetAdmissionAuthority({
		path: join(process.cwd(), "budget.sqlite"),
		now: () => now,
		iacPricedSettlementTrust: { verify: () => false },
		snapshot: create(BudgetLedgerSnapshotSchema, {
			identity: {
				tenantId: "tenant-a",
				budgetId: "hosting",
				periodId: "2026-01",
				policyRevision: "r1",
			},
			limitMicros: 3_000_000,
			observedAt: "2026-01-01T00:00:00Z",
			validUntil,
			providerAccounts: [
				create(BudgetProviderAccountSchema, {
					providerAccountId: "account-a",
					limitMicros: 3_000_000,
				}),
			],
		}),
	});
	routeAuthority = createSqliteIacRouteAuthority({
		path: join(process.cwd(), "route.sqlite"),
		verifyOperation: () => true,
	});
	const financial = createIacFinancialServices({
		authority: budgetAuthority,
		now: () => now,
		pricing: {
			modelId: "terms",
			revision: "1",
			scenario,
			bindings: [{ resourceId: "web", candidateIndex: 0 }],
		},
		verifyLiability: () => true,
		issueLiability: ({ inventory, priced }) =>
			create(IacTargetLiabilityEvidenceSchema, {
				evidenceRef: "bound:1",
				targetId: inventory.targetId,
				tenantId: inventory.tenantId,
				planDigest: inventory.planDigest,
				inventoryHash: priced.inventoryHash,
				modelHash: priced.modelHash,
				quoteHash: priced.quote.quoteHash,
				maximumMicrosExact: 1_500_000n,
				observedAt: "2026-01-01T00:00:00Z",
				validUntil,
				providerAccounts: [
					{ providerAccountId: "account-a", liabilityMicros: 1_500_000 },
				],
			}),
		authorize: ({ requestDigest, quote, identity }) => ({
			gate: { effect: "allow", reasons: [], events: [] },
			proof: create(HostingPolicyProofSchema, {
				requestDigest,
				quoteId: quote.quoteId,
				quoteDigest: hostingQuoteDigest(quote),
				identity,
				effect: "allow",
				policyHash: "policy:1",
				evidenceRef: "gate:1",
				obligationsSatisfied: true,
			}),
		}),
	});
	const route = createDirectRoutePort({
		authority: routeAuthority,
		hashInventory: (plan) => {
			const hash = financial.assess(plan).inventoryHash;
			if (!hash) throw new Error("inventory hash missing");
			return hash;
		},
	});
	process.env.ALCHEMY_HOME = join(process.cwd(), "auth");
	const provider = createAlchemyIacProvider({
		stateOwnership: testStateOwnership,
		stack,
		runtimeLayer: Alchemist.layer(),
		runtimeDirectory: process.cwd(),
		composite: {
			proofRef: "host:source",
			environmentDigest: `sha256:${"d".repeat(64)}`,
			sourceRequirements: [
				{
					resourceId: "web",
					resourceType: "Rivet.DurableObject",
					bindleName: "shop",
					applicationName: "web",
					sourceKind: "rivet-http",
					sourcePath: main,
				},
			],
			verifyEnvironment: () => true,
			verifyPlan: ({ sourceClaims }) =>
				sourceClaims.length === 1 && sourceClaims[0]?.sourcePath === main,
		},
		target: alchemyTarget({
			targetId: "yard",
			tenantId: "tenant-a",
			stackName: "Topic",
			stage: "test",
			programResourceId: "topic",
			sourceDigest,
			inventoryEvidenceRef: "inventory:1",
			resources: [
				{
					resourceId: "web",
					resourceType: "Rivet.DurableObject",
					providerId: "fixture-host",
					providerAccountRef: "account-a",
					productId: "actor",
				},
			],
		}),
		financial,
		route,
		resolveRoute: ({ requestId }) => ({
			requestId: requestId ?? "request-1",
			operation: {
				operationId: `sha256:${"f".repeat(64)}`,
				authorization: "host:proof",
			},
		}),
	});
	const program = {
		programId: "topic",
		deploymentId: "d",
		resourceId: "topic",
		provider: "fixture-host",
		driver: "external",
		action: "apply",
		stackName: "Topic",
		operationGeneration: "generation-1",
	};
	const plan = await provider.preview(program);
	if (plan.changes !== 1 || poolMain !== main)
		throw new Error("Alchemy selected the wrong pool main");
	if (reconciliations !== 0)
		throw new Error("preview reconciled the Rivet resource");
	const assessment = await provider.assessPricing(program);
	const ranking = rankIacTargets({
		tenantId: "tenant-a",
		workloadRef: "workload:1",
		action: scenario.action,
		at: scenario.at,
		horizon: scenario.horizon,
		candidates: [
			{
				workloadRef: "workload:1",
				inventory: assessment.inventory,
				pricing: assessment.pricing,
			},
		],
	});
	const selected = ranking.ranking[0];
	if (
		ranking.coverage !== "complete" ||
		ranking.ranking.length !== 1 ||
		selected?.targetId !== "yard" ||
		selected.source !== "developer-supplied" ||
		selected.incrementalBilled.decimal !== "1" ||
		ranking.budget.evaluation !== "not-evaluated" ||
		ranking.budget.reservation !== "not-created" ||
		reconciliations !== 0
	)
		throw new Error(
			"priced routing did not select the Rivet target before admission",
		);
	const { targetId, inventoryHash, modelHash, quoteHash } = selected;
	const outcome = await provider.applyWithAdmission(program, "request-1", {
		kind: "priced",
		targetId,
		inventoryHash,
		modelHash,
		quoteHash,
	});
	if (
		outcome.admission.status !== "admitted" ||
		outcome.admission.budget.evaluation !== "allowed" ||
		outcome.admission.budget.reservation !== "held" ||
		reconciliations !== 1 ||
		reconciledResource?.name !== "web" ||
		exposureAtReconcile?.reservedMicros !== 1_500_000 ||
		exposureAtReconcile?.unbounded !== 0
	)
		throw new Error("Rivet reconciliation did not hold the priced budget");

	const bundleDirectory = join(process.cwd(), "pool");
	await mkdir(bundleDirectory);
	await symlink(
		fileURLToPath(new URL("../node_modules", import.meta.url)),
		join(bundleDirectory, "node_modules"),
		process.platform === "win32" ? "junction" : "dir",
	);
	const bundle = (input, entryFileNames) =>
		Effect.runPromise(
			Bundle.build(
				{
					input,
					platform: "node",
					external: ["rivetkit", /^rivetkit\//, /^@rivetkit\/(?!effect(\/|$))/],
					resolve: { conditionNames: [...Bundle.NODE_CONDITION_NAMES] },
					plugins: [],
				},
				{
					dir: bundleDirectory,
					format: "esm",
					entryFileNames,
					codeSplitting: false,
				},
			),
		);
	const runnerEnv = {
		PATH: process.env.PATH,
		NODE_ENV: "test",
		RIVET_ENDPOINT: publicUrl,
		RIVET_POOL: "default",
		HOBO_TEST_TOPIC_EXPIRY: process.env.HOBO_TEST_TOPIC_EXPIRY,
		HOBO_TEST_APP_KIND: process.env.HOBO_TEST_APP_KIND,
	};
	await bundle(poolMain, "node.mjs");
	runner = spawn(process.execPath, [join(bundleDirectory, "node.mjs")], {
		env: runnerEnv,
		stdio: ["ignore", "pipe", "pipe"],
	});
	runnerDone = once(runner, "exit");
	let announceReady;
	const readySignal = new Promise((resolve) => {
		announceReady = resolve;
	});
	for (const output of [runner.stdout, runner.stderr])
		output.on("data", (chunk) => {
			runnerLog = (runnerLog + chunk).slice(-12000);
			if (runnerLog.includes("rivet-bindle-messaging-pool-ready"))
				announceReady();
		});
	let readyTimer;
	try {
		await Promise.race([
			readySignal,
			runnerDone.then(() => {
				throw new Error("Rivet topic pool exited before readiness");
			}),
			new Promise((_, reject) => {
				readyTimer = setTimeout(
					() => reject(new Error("Rivet topic pool startup timed out")),
					30_000,
				);
			}),
		]);
	} finally {
		clearTimeout(readyTimer);
	}
	client = createClient({
		endpoint: publicUrl,
		token,
		disableMetadataLookup: true,
	});
	process.env.RIVET_ENDPOINT = publicUrl;
	const component = await compileNamedJobs();
	const worker = composition.jobs.job("worker");
	const reports = composition.jobs.job("reports");
	const started = await instantiateNamedBindleAsync(
		{
			worker: { kind: "job", host: worker },
			reports: { kind: "job", host: reports },
		},
		{
			component,
			verify: (candidate, bindings) =>
				candidate.digest === component.digest &&
				candidate.instantiate === component.instantiate &&
				bindings.worker.host === worker &&
				bindings.reports.host === reports,
		},
	);
	if (
		started.status !== "started" ||
		(await started.value.run()) !== "accepted:accepted"
	)
		throw new Error("named component jobs were not routed to Rivet");
	const actor = client.web.getOrCreate(["tenant-a"]);
	const call = () => actor.fetch("/", { method: "GET" });
	const firstResponse = await call();
	const first = await firstResponse.json();
	const secondResponse = await call();
	const second = await secondResponse.json();
	const denied = await client.web
		.getOrCreate(["tenant-b"])
		.fetch("/", { method: "GET" });
	if (
		firstResponse.status !== 200 ||
		secondResponse.status !== 200 ||
		denied.status !== 403 ||
		first.tag !== "committed" ||
		first.queueTag !== "committed" ||
		first.jobTag !== "accepted" ||
		first.reportTag !== "accepted" ||
		first.messageId !== "order-1" ||
		JSON.stringify(second) !== JSON.stringify(first)
	)
		throw new Error(
			`scoped topic application failed: ${JSON.stringify({ first, second, deniedStatus: denied.status })}`,
		);
	const jobDeadline = Date.now() + 20_000;
	while (
		(!runnerLog.includes("rivet-bindle-job-executed") ||
			!runnerLog.includes("rivet-bindle-report-executed")) &&
		Date.now() < jobDeadline
	)
		await new Promise((resolve) => setTimeout(resolve, 100));
	if (!runnerLog.includes("rivet-bindle-job-executed"))
		throw new Error("native Rivet job was not delivered");
	if (!runnerLog.includes("rivet-bindle-report-executed"))
		throw new Error("native Rivet report job was not delivered");
	process.stdout.write("rivet-bindle-job-messaging-live-ok");
} catch (error) {
	process.stderr.write(
		`Rivet engine log:\n${engineLog}\nRivet pool log:\n${runnerLog}\n`,
	);
	throw error;
} finally {
	if (budgetAuthority) budgetAuthority.close();
	if (routeAuthority) routeAuthority.close();
	if (client) await client.dispose();
	if (runner && runner.exitCode === null && runner.signalCode === null)
		runner.kill("SIGTERM");
	if (runnerDone) {
		const timer = setTimeout(() => runner.kill("SIGKILL"), 5000);
		await runnerDone;
		clearTimeout(timer);
	}
	if (engine.exitCode === null && engine.signalCode === null)
		engine.kill("SIGTERM");
	const timer = setTimeout(() => engine.kill("SIGKILL"), 5000);
	await engineDone;
	clearTimeout(timer);
}
