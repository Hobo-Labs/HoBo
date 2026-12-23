import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";

const HIGHEST_FETCH_BLOCKED_PORT = 10_080;
export const LOWEST_ENGINE_PORT = HIGHEST_FETCH_BLOCKED_PORT + 1;
const LINUX_DEFAULT_FIRST_EPHEMERAL_PORT = 32_768;
const PORT_SEARCH_LIMIT = 1_000;
const ENGINE_START_ATTEMPTS = 3;

class EnginePortCollision extends Error {}

function firstEphemeralPort(): number {
	try {
		const first = Number(
			readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8")
				.trim()
				.split(/\s+/u)[0],
		);
		if (Number.isInteger(first) && first > LOWEST_ENGINE_PORT + 1_024)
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
		const port = randomInt(LOWEST_ENGINE_PORT, end);
		if (!ports.has(port) && (await loopbackPortIsFree(port))) ports.add(port);
	}
	return [...ports];
}

export async function startEngine(directory: string, token: string) {
	for (let attempt = 1; ; attempt++) {
		try {
			return await startEngineOnce(join(directory, `engine-${attempt}`), token);
		} catch (error) {
			if (
				!(error instanceof EnginePortCollision) ||
				attempt === ENGINE_START_ATTEMPTS
			)
				throw error;
		}
	}
}

async function startEngineOnce(directory: string, token: string) {
	const require = createRequire(import.meta.url);
	const rivetRequire = createRequire(require.resolve("rivetkit"));
	const { getEnginePath } = rivetRequire("@rivetkit/engine-cli");

	const [enginePort, peerPort, metricsPort] = await reserveNonEphemeralPorts(3);

	const logDirectory = join(directory, "log");
	const objects = join(directory, "objects");
	await mkdir(logDirectory, { recursive: true });
	await mkdir(objects, { recursive: true });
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
	const configFile = join(directory, "engine.json");
	await writeFile(configFile, JSON.stringify(config));
	const engine = spawn(getEnginePath(), ["--config", configFile], {
		stdio: ["ignore", "pipe", "pipe"],
		cwd: directory,
		env: {
			PATH: process.env.PATH,
			TOKIO_WORKER_THREADS: "2",
			TMPDIR: process.env.TMPDIR,
		},
	});
	let engineLog = "";
	for (const stream of [engine.stdout, engine.stderr]) {
		stream.on("data", (chunk) => {
			engineLog = (engineLog + chunk).slice(-12000);
		});
	}
	const engineDone = once(engine, "exit");

	async function close() {
		if (engine.exitCode === null && engine.signalCode === null)
			engine.kill("SIGTERM");
		const timer = setTimeout(() => engine.kill("SIGKILL"), 5000);
		await engineDone;
		clearTimeout(timer);
	}
	try {
		const startupDeadline = Date.now() + 30_000;
		let ready = false;
		while (Date.now() < startupDeadline) {
			if (engine.exitCode !== null || engine.signalCode !== null)
				throw new EnginePortCollision(
					"Rivet engine exited before becoming ready",
				);
			if (engineLog.includes("AddrInUse"))
				throw new EnginePortCollision("Rivet engine port is taken");
			if (
				engineLog.includes(
					`HTTP server listening on 127.0.0.1:${enginePort}`,
				) &&
				(await namespacesStatus(publicUrl, token)) === 200 &&
				engine.exitCode === null &&
				engine.signalCode === null
			) {
				ready = true;
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		if (!ready)
			throw new Error("Rivet engine did not become ready within 30 seconds");
		return { publicUrl, close, log: () => engineLog };
	} catch (error) {
		await close();
		if (error instanceof EnginePortCollision)
			throw new EnginePortCollision(`${error.message}\n${engineLog}`);
		throw new Error(engineLog, { cause: error });
	}
}

async function namespacesStatus(publicUrl: string, token: string) {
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
