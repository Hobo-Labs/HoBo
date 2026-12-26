import { type ChildProcess, spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startActorProcess } from "@hobo/testing-conformance/actor-process";
import type { DistributedActorDeployment } from "@hobo/testing-conformance/runtime-authoring";
import {
	generateDaprComponentYaml,
	parseDaprComponentSpec,
	scopesFromAllow,
} from "../../src/components.js";
import { tenantScopedAppId } from "../../src/config.js";

const STATE_STORE = "actorstate";
const APP_ID = tenantScopedAppId("conformance", "camp", "app");
const READY_TIMEOUT_MS = 30_000;
const LOG_LIMIT = 8_000;
const LISTEN_PORTS_BELOW_OUTGOING = { from: 20_000, to: 32_768 };
const PORT_ATTEMPTS = 50;
const TS_SOURCE_LOADER = createRequire(import.meta.url).resolve(
	"@hobo/testing-contract-harness/ts-source-loader",
);

export interface DaprBinaries {
	readonly daprd: string;
	readonly stateServer: string;
}

export function daprBinariesFromEnv(): DaprBinaries | undefined {
	const daprd = process.env.HOBO_DAPRD_BIN;
	const stateServer = process.env.HOBO_VALKEY_SERVER_BIN;
	return daprd && stateServer ? { daprd, stateServer } : undefined;
}

export interface DaprDeployment extends DistributedActorDeployment {
	readonly httpEndpoint: string;
	readonly stateStoreName: string;
	crashStateStoreAndSidecars(): Promise<void>;
}

interface RunningServer {
	readonly child: ChildProcess;
	readonly exited: Promise<unknown>;
	readonly log: () => string;
}

async function listenOn(port: number): Promise<Server | undefined> {
	const server = createServer();
	try {
		server.listen(port, "127.0.0.1");
		await once(server, "listening");
		return server;
	} catch {
		return undefined;
	}
}

async function freePorts(count: number): Promise<readonly number[]> {
	const { from, to } = LISTEN_PORTS_BELOW_OUTGOING;
	const held = new Map<number, Server>();
	for (let tries = 0; held.size < count && tries < PORT_ATTEMPTS; tries++) {
		const port = randomInt(from, to);
		const server = await listenOn(port);
		if (server) held.set(port, server);
	}
	await Promise.all(
		[...held.values()].map((server) => once(server.close(), "close")),
	);
	if (held.size < count) throw new Error(`found no ${count} free ports`);
	return [...held.keys()];
}

function startServer(command: string, args: readonly string[]): RunningServer {
	const child = spawn(command, [...args], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	let log = "";
	for (const stream of [child.stdout, child.stderr])
		stream?.on("data", (chunk) => {
			log = (log + String(chunk)).slice(-LOG_LIMIT);
		});
	return { child, exited: once(child, "exit"), log: () => log };
}

async function killServers(servers: readonly RunningServer[]): Promise<void> {
	for (const { child } of servers) child.kill("SIGKILL");
	await Promise.all(servers.map(({ exited }) => exited));
}

const component = (statePort: number) =>
	generateDaprComponentYaml(
		parseDaprComponentSpec({
			name: STATE_STORE,
			type: "state.redis",
			metadata: {
				redisHost: `127.0.0.1:${statePort}`,
				redisPassword: "",
			},
			scopes: scopesFromAllow(APP_ID, []),
		}),
	).body;

async function waitUntilReady(
	httpEndpoint: string,
	server: RunningServer,
): Promise<void> {
	const deadline = Date.now() + READY_TIMEOUT_MS;
	while (Date.now() < deadline && server.child.exitCode === null) {
		try {
			const response = await fetch(`${httpEndpoint}/v1.0/healthz/outbound`, {
				signal: AbortSignal.timeout(1_000),
			});
			if (response.ok) return;
		} catch {}
		await delay(50);
	}
	throw new Error(`daprd did not become ready\n${server.log()}`);
}

export async function startDaprDeployment(
	{ daprd, stateServer }: DaprBinaries,
	leaseTtlMs: number,
): Promise<DaprDeployment> {
	const directory = await mkdtemp(join(tmpdir(), "hobo-dapr-live-"));
	const components = join(directory, "components");
	const data = join(directory, "state");
	await mkdir(components);
	await mkdir(data);
	const [statePort = 0, ...rest] = await freePorts(9);
	await writeFile(join(components, "state.yaml"), component(statePort));
	const sidecarPorts = [rest.slice(0, 4), rest.slice(4)];
	const endpoints = sidecarPorts.map(([http]) => `http://127.0.0.1:${http}`);
	let servers: RunningServer[] = [];

	const start = async () => {
		servers = [
			startServer(stateServer, [
				...["--port", String(statePort), "--bind", "127.0.0.1"],
				...["--dir", data, "--save", ""],
				...["--appendonly", "yes", "--appendfsync", "always"],
			]),
		];
		const sidecars = sidecarPorts.map(([http, grpc, internal, metrics]) =>
			startServer(daprd, [
				...["--app-id", APP_ID, "--resources-path", components],
				...["--dapr-listen-addresses", "127.0.0.1"],
				...["--dapr-http-port", String(http)],
				...["--dapr-grpc-port", String(grpc)],
				...["--dapr-internal-grpc-port", String(internal)],
				...["--metrics-port", String(metrics)],
			]),
		);
		servers.push(...sidecars);
		await Promise.all(
			sidecars.map((sidecar, index) =>
				waitUntilReady(endpoints[index] ?? "", sidecar),
			),
		);
	};
	const stop = async () => {
		await killServers(servers);
		await rm(directory, { recursive: true, force: true });
	};

	try {
		await start();
	} catch (error) {
		await stop();
		throw error;
	}
	let started = 0;
	return {
		leaseTtlMs,
		recoveryMs: 10_000,
		httpEndpoint: endpoints[0] ?? "",
		stateStoreName: STATE_STORE,
		startProcess: () =>
			startActorProcess({
				modulePath: fileURLToPath(
					new URL("../fixtures/dapr-actor-process.ts", import.meta.url),
				),
				args: [
					endpoints[started++ % endpoints.length] ?? "",
					STATE_STORE,
					String(leaseTtlMs),
				],
				execArgv: [
					"--experimental-transform-types",
					"--no-warnings",
					"--import",
					TS_SOURCE_LOADER,
				],
			}),
		async crashStateStoreAndSidecars() {
			await killServers(servers);
			await start();
		},
		stop,
	};
}
