import { type ChildProcess, spawn } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { getEnginePath } = createRequire(require.resolve("rivetkit"))(
	"@rivetkit/engine-cli",
) as { getEnginePath: () => string };

const HIGHEST_FETCH_BLOCKED_PORT = 10_080;
export const LOWEST_FIXTURE_PORT = HIGHEST_FETCH_BLOCKED_PORT + 1;
const LINUX_DEFAULT_FIRST_EPHEMERAL_PORT = 32_768;
const PORT_SEARCH_LIMIT = 1_000;
const ENGINE_START_ATTEMPTS = 3;
const ENGINE_READY_TIMEOUT_MS = 30_000;
const ENGINE_STOP_GRACE_MS = 5_000;
const ENGINE_LOG_LIMIT = 12_000;

class EnginePortCollision extends Error {}

function firstEphemeralPort(): number {
	try {
		const first = Number(
			readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8")
				.trim()
				.split(/\s+/u)[0],
		);
		if (Number.isInteger(first) && first > LOWEST_FIXTURE_PORT + 1_024)
			return first;
	} catch {}
	return LINUX_DEFAULT_FIRST_EPHEMERAL_PORT;
}

function loopbackPortIsFree(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const server = createServer();
		server.once("error", () => resolve(false));
		server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
	});
}

async function reserveNonEphemeralPorts(count: number): Promise<number[]> {
	const end = firstEphemeralPort();
	const ports = new Set<number>();
	for (let tries = 0; ports.size < count; tries++) {
		if (tries === PORT_SEARCH_LIMIT)
			throw new Error("no free loopback port below the ephemeral range");
		const port = randomInt(LOWEST_FIXTURE_PORT, end);
		if (!ports.has(port) && (await loopbackPortIsFree(port))) ports.add(port);
	}
	return [...ports];
}

export interface RivetFailureDetection {
	readonly node_lost_threshold?: number;
	readonly node_update_ping_interval?: number;
}

function engineConfig(
	token: string,
	[guardPort, peerPort, metricsPort]: readonly number[],
	directory: string,
	pegboard: RivetFailureDetection,
) {
	const publicUrl = `http://127.0.0.1:${guardPort}`;
	return {
		auth: { admin_token: token },
		guard: { host: "127.0.0.1", port: guardPort },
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
			log_directory: join(directory, "log"),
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
		object_storage: {
			primary: { file_system: { path: join(directory, "objects") } },
		},
		telemetry: { enabled: false },
		pegboard,
		runtime: {
			worker_shutdown_duration: 1,
			guard_shutdown_duration: 1,
			force_shutdown_duration: 5,
		},
	};
}

interface EngineProcess {
	readonly child: ChildProcess;
	readonly exited: Promise<unknown>;
}

async function killEngineProcess({ child, exited }: EngineProcess) {
	child.kill("SIGKILL");
	await exited;
}

async function stopEngineProcess({ child, exited }: EngineProcess) {
	if (child.exitCode === null && child.signalCode === null)
		child.kill("SIGTERM");
	const timer = setTimeout(() => child.kill("SIGKILL"), ENGINE_STOP_GRACE_MS);
	await exited;
	clearTimeout(timer);
}

async function namespacesStatus(
	publicUrl: string,
	token: string,
): Promise<number | undefined> {
	try {
		const response = await fetch(`${publicUrl}/namespaces`, {
			headers: { authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(1_000),
		});
		await response.arrayBuffer();
		return response.status;
	} catch {
		return undefined;
	}
}

async function waitUntilEngineServesToken(
	publicUrl: string,
	token: string,
	{ child }: EngineProcess,
) {
	const deadline = Date.now() + ENGINE_READY_TIMEOUT_MS;
	const running = () => child.exitCode === null && child.signalCode === null;
	while (Date.now() < deadline) {
		if (!running())
			throw new EnginePortCollision("Rivet engine exited during startup");
		const status = await namespacesStatus(publicUrl, token);
		if (status === 401)
			throw new EnginePortCollision(
				"another Rivet engine owns this engine's guard port",
			);
		if (status === 200 && running()) return;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error("Rivet engine did not become ready before its deadline");
}

export interface IsolatedRivetEngine {
	readonly publicUrl: string;
	readonly token: string;
	readonly httpPorts: readonly number[];
	readonly log: string;
	restart(): Promise<void>;
	crash(): Promise<void>;
	stop(): Promise<void>;
}

export async function startIsolatedRivetEngine(
	httpPortCount = 1,
	root = process.cwd(),
	failureDetection: RivetFailureDetection = {},
): Promise<IsolatedRivetEngine> {
	let log = "";
	for (let attempt = 1; ; attempt++) {
		const ports = await reserveNonEphemeralPorts(3 + httpPortCount);
		const token = `local-test-${randomUUID()}`;
		const directory = join(root, `engine-${attempt}`);
		await mkdir(join(directory, "log"), { recursive: true });
		await mkdir(join(directory, "objects"), { recursive: true });
		const configFile = join(directory, "engine.json");
		await writeFile(
			configFile,
			JSON.stringify(engineConfig(token, ports, directory, failureDetection)),
		);
		const publicUrl = `http://127.0.0.1:${ports[0]}`;
		const spawnEngine = (): EngineProcess => {
			const child = spawn(getEnginePath(), ["--config", configFile], {
				stdio: ["ignore", "pipe", "pipe"],
			});
			for (const stream of [child.stdout, child.stderr])
				stream?.on("data", (chunk) => {
					log = (log + chunk).slice(-ENGINE_LOG_LIMIT);
				});
			return { child, exited: once(child, "exit") };
		};
		let engine = spawnEngine();
		try {
			await waitUntilEngineServesToken(publicUrl, token, engine);
		} catch (error) {
			await stopEngineProcess(engine);
			if (
				error instanceof EnginePortCollision &&
				attempt < ENGINE_START_ATTEMPTS
			)
				continue;
			throw new Error(`${String(error)}\nRivet engine log:\n${log}`);
		}
		const replaceEngine = async (
			end: (engine: EngineProcess) => Promise<void>,
		) => {
			await end(engine);
			engine = spawnEngine();
			await waitUntilEngineServesToken(publicUrl, token, engine);
		};
		return {
			publicUrl,
			token,
			httpPorts: ports.slice(3),
			get log() {
				return log;
			},
			restart: () => replaceEngine(stopEngineProcess),
			crash: () => replaceEngine(killEngineProcess),
			stop: () => stopEngineProcess(engine),
		};
	}
}

export function reportLiveFixturePassed(marker: string): Promise<never> {
	return new Promise(() => {
		process.stdout.write(marker, () => process.exit(0));
	});
}
