import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type BindleKvAsyncImports,
	instantiateBindleKvAsync,
} from "@hobo/runtime-core/bindle-kv-host";
import * as Effect from "effect/Effect";
import { setup } from "rivetkit";
import { createClient } from "rivetkit/client";
import { setupTest } from "rivetkit/test";
import type { TestContext } from "vitest";
import { createRivetBindleKvApplication } from "../src/rivet-bindle-kv.ts";
import { createRivetBindleKvMappers } from "../src/rivet-bindle-kv-mapper.ts";
import { createRivetAsyncKvActor } from "../src/rivet-kv-runtime.js";
import { readyStore, readyWeb } from "./support/ready-actor.js";
import { startFixtureEngine } from "./support/rivet-test-engine.js";
import { waitForHttpReady } from "./wait-for-http-ready.mts";

const token = "local-test-token";
const engine = await startFixtureEngine(token, 2);
const publicUrl = engine.endpoint;
const httpPort = engine.httpPort();
const combinedHttpPort = engine.httpPort(1);

const callbacks: Array<Parameters<TestContext["onTestFinished"]>[0]> = [];
async function shutdownWithin<T>(
	name: string,
	action: () => Promise<T>,
): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			action(),
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() => reject(new Error(`${name} shutdown timed out`)),
					5000,
				);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}
// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion
const fixtureContext = {
	onTestFinished(callback: Parameters<TestContext["onTestFinished"]>[0]) {
		callbacks.push(callback);
	},
} as TestContext;
let combinedRegistry: ReturnType<typeof setup> | undefined;
let fixedClient: ReturnType<typeof createClient> | undefined;
const storage = createRivetAsyncKvActor({
	actorName: "store",
	semanticDigest: `sha256:${"a".repeat(64)}`,

	verifyIngress: ({ actorName }) => actorName === "store",
	authorize: ({ actorKey, headers }) =>
		["tenant-a", "tenant-b"].includes(actorKey[0] ?? "") &&
		headers.get("authorization") === "test",
});
const registry = setup({
	use: { store: storage.actor },
	noWelcome: true,
	endpoint: publicUrl,
	token,
	startEngine: false,
	httpHost: "127.0.0.1",
	httpPort,
	shutdown: { gracePeriodMs: 2000, disableSignalHandlers: true },
});
try {
	await waitForHttpReady(publicUrl, engine.child);
	const { client } = await setupTest(fixtureContext, registry);

	const actorKey = ["tenant-a", "application"];
	const actorId = await readyStore(client.store, actorKey);
	await registry.shutdown();
	const liveClient = createClient({ endpoint: publicUrl, token });
	fixedClient = liveClient;
	const liveStore = liveClient.store;
	if (liveStore === undefined) throw new Error("store client is unavailable");
	const attestations: string[] = [];
	const journal: Array<{ requestId: string; fingerprint: string }> = [];
	let dispatches = 0;
	let scopeActive = true;
	let revokeOnFetch = false;
	const binding = createRivetBindleKvApplication({
		actorName: "web",
		graph: {
			bindleName: "app",
			applicationName: "web",
			resources: {
				web: { name: "web", kind: "web", declaredAllow: [], dependsOn: ["kv"] },
				settings: {
					name: "settings",
					kind: "kv",
					declaredAllow: ["get", "set"],
					dependsOn: [],
				},
			},
			edges: [{ from: "web", to: "settings" }],
		},
		resourceName: "settings",
		maxInFlight: 2,
		timeoutMs: 5000,
		verifyKv: () => scopeActive,
		storage,
		transport: {
			actorName: "store",
			actorId,
			actorKey,
			semanticDigest: `sha256:${"a".repeat(64)}`,
			verifyTransport: (claim) => {
				attestations.push(claim.phase);
				if (claim.phase === "dispatch")
					journal.push({
						requestId: claim.requestId,
						fingerprint: claim.fingerprint,
					});

				return claim.actorId === actorId && claim.singleDispatch === true;
			},
			fetch: async (path, init) => {
				dispatches++;
				const headers = new Headers(init.headers);
				headers.set("authorization", "test");
				const response = await liveStore
					.getForId(actorId)
					.fetch(path, { ...init, headers });
				if (revokeOnFetch) scopeActive = false;
				return response;
			},
		},
		verifyScope: (claim) =>
			scopeActive &&
			claim.scope.actorId === actorId &&
			claim.scope.actorKey.join("/") === "tenant-a/application",
		authorize: ({ actorKey, request }) =>
			actorKey[0] === "tenant-a" &&
			request.headers.get("authorization") === "http-test",
		application: (kv, wit) => async (request) => {
			const path = new URL(request.url).pathname;
			if (path === "/ready") return new Response("ready");
			if (path === "/wasm") {
				const directory = process.env.HOBO_KV_COMPONENT_DIR;
				if (!directory) throw new Error("component directory missing");
				const { instantiate } = await import(
					pathToFileURL(join(directory, "probe.js")).href
				);
				const factory = (imports: BindleKvAsyncImports) =>
					instantiate(
						async (name: string) =>
							WebAssembly.compile(await readFile(join(directory, name))),
						imports,
					);
				const digest = `sha256:${createHash("sha256")
					.update(await readFile(join(directory, "..", "probe.wasm")))
					.digest("hex")}`;
				const component = {
					digest,
					imports: ["hobo:keyvalue/store@0.1.0"],
					instantiate: factory,
				};
				const started = await instantiateBindleKvAsync(wit, {
					component,
					verify: (candidate, host) =>
						candidate.digest === digest &&
						candidate.instantiate === factory &&
						host === wit,
				});
				if (started.status !== "started")
					throw new Error(`component startup ${started.status}`);
				return Response.json({ component: await started.value.run() });
			}
			if (path === "/write")
				return Response.json(
					await kv.set("greeting", new TextEncoder().encode("hello")),
				);
			const result = await kv.get("greeting");
			return result.status === "ok"
				? Response.json({
						status: "ok",
						value: result.value && new TextDecoder().decode(result.value),
					})
				: Response.json(result);
		},
	});
	const application = binding.application;
	combinedRegistry = setup({
		use: { web: application.http.actor, store: storage.actor },
		noWelcome: true,
		endpoint: publicUrl,
		token,
		startEngine: false,
		httpHost: "127.0.0.1",
		httpPort: combinedHttpPort,
		shutdown: { gracePeriodMs: 2000, disableSignalHandlers: true },
	});
	const source = {
		main: new URL(import.meta.url).pathname,
		resourceName: "web",
		actorName: "web",
		kind: "web" as const,
		sourceDigest: `sha256:${"b".repeat(64)}`,
		sourceFence: {
			sourceDigest: `sha256:${"b".repeat(64)}`,
			environmentDigest: `sha256:${"a".repeat(64)}`,
			proofRef: "test:source",
			verify: () => true,
		},
		registry: combinedRegistry,
		binding: application.http,
		verifySource: () => true,
	};
	const mapper = createRivetBindleKvMappers({
		application: binding,
		source,
		poolDigest: `sha256:${"c".repeat(64)}`,
		isolationDigest: `sha256:${"d".repeat(64)}`,
		poolHost: {
			deployExternal: () => Effect.void,
			deployDockerfile: () => Effect.void,
			deployCrate: () => Effect.void,
		},
		verifyPool: () => true,
	}).web;
	mapper.validate({
		declaration: {
			name: "web",
			kind: "web",
			stableId: "web:web",
			declaredAllow: [],
			dependsOn: ["kv"],
			annotations: [],
		},
		entrypoint: application.http.entrypoint,
		requirements: {},
		bindleName: "app",
		dependencyDeclarations: {
			settings: {
				name: "settings",
				kind: "kv",
				stableId: "kv:settings",
				declaredAllow: ["get", "set"],
				dependsOn: [],
				annotations: [],
			},
		},
	});
	const { client: combined } = await setupTest(
		fixtureContext,
		combinedRegistry,
	);
	const combinedWeb = combined.web;
	if (combinedWeb === undefined) throw new Error("web client is unavailable");
	const web = await readyWeb(combinedWeb);
	const write = await web.fetch("/write", {
		method: "POST",
		redirect: "error",
		headers: { authorization: "http-test" },
	});
	const written = await write.json();
	if (write.status !== 200 || written.status !== "ok")
		throw new Error(`write failed: ${JSON.stringify(written)}`);
	const read = await web.fetch("/read", {
		method: "GET",
		redirect: "error",
		headers: { authorization: "http-test" },
	});
	const value = await read.json();
	if (read.status !== 200 || value.status !== "ok" || value.value !== "hello")
		throw new Error(`read failed: ${JSON.stringify(value)}`);
	if (
		dispatches !== 2 ||
		attestations.join(",") !== "dispatch,receipt,dispatch,receipt"
	)
		throw new Error(`unexpected transport calls ${dispatches} ${attestations}`);
	const denied = await web.fetch("/read", {
		method: "GET",
		redirect: "error",
		headers: { authorization: "other" },
	});
	if (denied.status !== 403 || dispatches !== 2)
		throw new Error("HTTP principal denial reached KV");
	await denied.arrayBuffer();
	const wasm = await web.fetch("/wasm", {
		method: "GET",
		redirect: "error",
		headers: { authorization: "http-test" },
	});
	const wasmResult = await wasm.json();
	if (
		wasm.status !== 200 ||
		wasmResult.component !== "ok:ok:9:denied:forbidden" ||
		Number(dispatches) !== 4
	)
		throw new Error(`component binding failed: ${JSON.stringify(wasmResult)}`);
	revokeOnFetch = true;
	const revoked = await web.fetch("/read", {
		method: "GET",
		redirect: "error",
		headers: { authorization: "http-test" },
	});
	const revokedBody = await revoked.json();
	if (
		revoked.status !== 503 ||
		revokedBody.execution !== "possibly-completed" ||
		Number(dispatches) !== 5
	)
		throw new Error(
			`revoked result was disclosed: ${JSON.stringify(revokedBody)}`,
		);
	/* oxlint-disable anti-slop/no-runtime-typeof */
	if (
		typeof journal[4]?.requestId !== "string" ||
		typeof journal[4]?.fingerprint !== "string"
	)
		throw new Error("host journal did not retain the operation correlation");
	/* oxlint-enable anti-slop/no-runtime-typeof */
} catch (error) {
	process.stderr.write(`Rivet engine log:\n${engine.log}\n`);
	throw error;
} finally {
	try {
		try {
			for (const callback of callbacks)
				await shutdownWithin("test context", async () => {
					await callback(fixtureContext);
				});
		} finally {
			try {
				if (fixedClient)
					await shutdownWithin("client", () => fixedClient.dispose());
			} finally {
				try {
					if (combinedRegistry)
						await shutdownWithin("combined registry", () =>
							combinedRegistry.shutdown(),
						);
				} finally {
					await shutdownWithin("registry", () => registry.shutdown());
				}
			}
		}
	} finally {
		await engine.stop();
	}
}
await new Promise<void>((resolve, reject) =>
	process.stdout.write(
		"rivet-bindle-kv-live-ok source-auth=stub pool-host=stub ingress=unverified receipt-auth=unverified host-journal=unverified",
		(error) => (error ? reject(error) : resolve()),
	),
);
process.exit(0);
