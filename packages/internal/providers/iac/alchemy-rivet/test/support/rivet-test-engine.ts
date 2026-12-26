import { type ChildProcess, spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const rivetRequire = createRequire(require.resolve("rivetkit"));

interface RivetEngineCliModule {
	readonly getEnginePath: () => string;
}

// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: @rivetkit/engine-cli exports getEnginePath() returning the local rivet-engine binary path.
const { getEnginePath } = rivetRequire(
	"@rivetkit/engine-cli",
) as RivetEngineCliModule;

const HIGHEST_FETCH_BLOCKED_PORT = 10_080;
export const LOWEST_FIXTURE_PORT = HIGHEST_FETCH_BLOCKED_PORT + 1;
const LINUX_DEFAULT_FIRST_EPHEMERAL_PORT = 32_768;
const PORT_SEARCH_LIMIT = 1_000;
const ENGINE_START_ATTEMPTS = 5;
export const ENGINE_READY_TIMEOUT_MS = 30_000;
export const ENGINE_STOP_GRACE_MS = 5_000;
const ENGINE_LOG_LIMIT = 12_000;
const ENGINE_PORT_COUNT = 3;
const PORT_COLLISION = /AddrInUse|Address in use/;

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

function engineConfig(
	token: string,
	[guardPort, peerPort, metricsPort]: readonly number[],
	directory: string,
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
		runtime: {
			worker_shutdown_duration: 1,
			guard_shutdown_duration: 1,
			force_shutdown_duration: 5,
		},
	};
}

async function stopFixtureProcess(
	child: ChildProcess,
	exited: Promise<unknown>,
) {
	if (child.exitCode === null && child.signalCode === null)
		child.kill("SIGTERM");
	const timer = setTimeout(() => child.kill("SIGKILL"), ENGINE_STOP_GRACE_MS);
	try {
		await exited;
	} finally {
		clearTimeout(timer);
	}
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

interface RunningEngine {
	readonly child: ChildProcess;
	readonly exited: Promise<unknown>;
	readonly endpoint: string;
	readonly ports: readonly number[];
	readonly log: () => string;
}

function engineIsRunning(child: ChildProcess) {
	return child.exitCode === null && child.signalCode === null;
}

async function waitUntilEngineOwnsItsPorts(
	engine: RunningEngine,
	token: string,
) {
	const listening = `HTTP server listening on ${new URL(engine.endpoint).host}`;
	const deadline = Date.now() + ENGINE_READY_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if (!engineIsRunning(engine.child) || PORT_COLLISION.test(engine.log()))
			throw new EnginePortCollision(engine.log());
		const status = await namespacesStatus(engine.endpoint, token);
		if (
			status === 200 &&
			engineIsRunning(engine.child) &&
			engine.log().includes(listening)
		)
			return;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(
		`Rivet engine did not become ready before its deadline\n${engine.log()}`,
	);
}

async function launchEngine(
	token: string,
	extraPorts: number,
	directoryFor: (attempt: number) => string,
	command: (configFile: string) => readonly [string, readonly string[]],
): Promise<RunningEngine> {
	for (let attempt = 1; ; attempt++) {
		const ports = await reserveNonEphemeralPorts(
			ENGINE_PORT_COUNT + extraPorts,
		);
		const directory = directoryFor(attempt);
		await mkdir(join(directory, "log"), { recursive: true });
		await mkdir(join(directory, "objects"), { recursive: true });
		const configFile = join(directory, "engine.json");
		await writeFile(
			configFile,
			JSON.stringify(engineConfig(token, ports, directory)),
		);
		const [file, args] = command(configFile);
		const child = spawn(file, args, {
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, RUST_LOG: "info" },
		});
		const exited = once(child, "exit");
		let engineLog = "";
		for (const stream of [child.stdout, child.stderr]) {
			stream?.on("data", (chunk) => {
				engineLog = (engineLog + chunk).slice(-ENGINE_LOG_LIMIT);
			});
		}
		const engine: RunningEngine = {
			child,
			exited,
			endpoint: `http://127.0.0.1:${ports[0]}`,
			ports,
			log: () => engineLog,
		};
		try {
			await waitUntilEngineOwnsItsPorts(engine, token);
			return engine;
		} catch (error) {
			await stopFixtureProcess(child, exited);
			if (
				!(error instanceof EnginePortCollision) ||
				attempt === ENGINE_START_ATTEMPTS
			)
				throw error;
		}
	}
}

export interface LocalRivetTestEngine {
	readonly endpoint: string;
	readonly token: string;
	readonly httpHost: string;
	readonly httpPort: number;
	readonly stop: () => Promise<void>;
}

export async function startLocalRivetTestEngine(
	prefix = "hobo-identity-rivet-engine-",
): Promise<LocalRivetTestEngine> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	const loopbackAuth = "ephemeral-loopback-harness";
	const engineBin = getEnginePath();
	const useTaskset =
		process.platform === "linux" && existsSync("/usr/bin/taskset");
	let engine: RunningEngine;
	try {
		engine = await launchEngine(
			loopbackAuth,
			1,
			(attempt) => join(dir, `engine-${attempt}`),
			(configFile) =>
				useTaskset
					? ["/usr/bin/taskset", ["-c", "0", engineBin, "--config", configFile]]
					: [engineBin, ["--config", configFile]],
		);
	} catch (error) {
		await rm(dir, { recursive: true, force: true });
		throw error;
	}
	const httpPort = engine.ports[ENGINE_PORT_COUNT];
	if (httpPort === undefined)
		throw new Error("failed to reserve local Rivet engine ports");

	return {
		endpoint: engine.endpoint,
		token: loopbackAuth,
		httpHost: "127.0.0.1",
		httpPort,
		stop: async () => {
			await stopFixtureProcess(engine.child, engine.exited);
			await rm(dir, { recursive: true, force: true });
		},
	};
}

export async function startFixtureEngine(
	token: string,
	httpPorts: 0 | 1 | 2,
	attempt?: number,
) {
	const engine = await launchEngine(
		token,
		httpPorts,
		(launch) =>
			join(
				process.cwd(),
				attempt === undefined
					? `engine-${launch}`
					: `engine-${attempt}-${launch}`,
			),
		(configFile) => [getEnginePath(), ["--config", configFile]],
	);
	return {
		child: engine.child,
		endpoint: engine.endpoint,
		get log() {
			return engine.log();
		},
		httpPort(index: 0 | 1 = 0) {
			const port = engine.ports[ENGINE_PORT_COUNT + index];
			if (port === undefined) throw new Error("No HTTP port reserved");
			return port;
		},
		async stop(runner?: ChildProcess, runnerDone?: Promise<unknown[]>) {
			try {
				if (runner && runnerDone) await stopFixtureProcess(runner, runnerDone);
			} finally {
				await stopFixtureProcess(engine.child, engine.exited);
			}
		},
	};
}

export async function finishLiveFixture(marker: string): Promise<never> {
	await new Promise<void>((resolve, reject) => {
		process.stdout.write(marker, (error) => {
			if (error) reject(error);
			else resolve();
		});
	});
	process.exit();
}
