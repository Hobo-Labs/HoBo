import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import {
	alchemyTarget,
	createAlchemyIacProvider,
} from "@hobo/iac-alchemy/provider";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Bundle from "alchemy/Bundle/Bundle";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createClient } from "rivetkit/client";
import { createRivetBindleTopicBusMappers } from "../src/rivet-http-topic-bus.ts";
import { testStateOwnership } from "./route-fixture.ts";
import { startFixtureEngine } from "./support/rivet-test-engine.js";
import { waitForHttpReady } from "./wait-for-http-ready.mts";

process.env.HOBO_TEST_TOPIC_EXPIRY = String(Date.now() + 120_000);
const {
	application,
	bus,
	deployed,
	registry,
	testRivetToken: token,
} = await import("./fixtures/rivet-bindle-topic-definition.mjs");
const engine = await startFixtureEngine(token, 0);
const publicUrl = engine.endpoint;

let runner;
let runnerDone;
let runnerLog = "";
let client;
try {
	await waitForHttpReady(publicUrl, engine.child);
	const main = fileURLToPath(
		new URL("./fixtures/rivet-bindle-topic-main.mjs", import.meta.url),
	);
	const definition = fileURLToPath(
		new URL("./fixtures/rivet-bindle-topic-definition.mjs", import.meta.url),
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
	const mappers = createRivetBindleTopicBusMappers({
		application,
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
	const stack = Stack(
		"Topic",
		{ providers, state: inMemoryState() },
		mapBindleToAlchemy(deployed, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}).pipe(Effect.map(() => ({}))),
	);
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
			tenantId: "tenant",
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
					providerAccountRef: "account",
					productId: "actor",
				},
			],
		}),
		financial: {
			assess: (inventory) => ({ inventory }),
			admit: async () => {
				throw new Error("unexpected admission");
			},
			revalidate: () => true,
			uncertain: () => {},
		},
	});
	const plan = await provider.preview({
		programId: "topic",
		deploymentId: "d",
		resourceId: "topic",
		provider: "fixture-host",
		driver: "external",
		action: "apply",
		stackName: "Topic",
	});
	if (plan.changes !== 1 || poolMain !== main)
		throw new Error("Alchemy selected the wrong pool main");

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
			if (runnerLog.includes("rivet-bindle-topic-pool-ready")) announceReady();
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
		first.orders?.tag !== "committed" ||
		first.orders.messageId !== "order-1" ||
		first.orders.sequence !== "1" ||
		first.audit?.tag !== "committed" ||
		first.audit.messageId !== "audit-1" ||
		first.audit.sequence !== "1" ||
		JSON.stringify(second) !== JSON.stringify(first)
	)
		throw new Error(
			`scoped topic application failed: ${JSON.stringify({ first, second, deniedStatus: denied.status })}`,
		);
	process.stdout.write("rivet-bindle-topic-live-ok");
} catch (error) {
	process.stderr.write(
		`Rivet engine log:\n${engine.log}\nRivet pool log:\n${runnerLog}\n`,
	);
	throw error;
} finally {
	try {
		if (client) await client.dispose();
	} finally {
		await engine.stop(runner, runnerDone);
	}
}
