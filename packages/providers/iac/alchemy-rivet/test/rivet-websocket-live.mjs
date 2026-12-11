import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { createClient } from "rivetkit/client";
import { startLocalRivetTestEngine } from "./support/rivet-test-engine.js";

const tsLoader =
	process.env.HOBO_TEST_TS_LOADER ??
	fileURLToPath(
		new URL("../../../../../scripts/lib/ts-loader.mts", import.meta.url),
	);
const engine = await startLocalRivetTestEngine();
const worker = spawn(
	process.execPath,
	[
		"--experimental-wasm-stack-switching",
		"--import",
		tsLoader,
		fileURLToPath(
			new URL("./fixtures/rivet-websocket-pool.mjs", import.meta.url),
		),
	],
	{
		env: {
			PATH: process.env.PATH,
			NODE_ENV: "test",
			TOKIO_WORKER_THREADS: "2",
			UV_THREADPOOL_SIZE: "1",
			RIVET_ENDPOINT: engine.endpoint,
			RIVET_TOKEN: engine.token,
			HOBO_TEST_WEBSOCKET_COMPONENT: process.env.HOBO_TEST_WEBSOCKET_COMPONENT,
			HOBO_TEST_WEBSOCKET_COMPOSED: process.env.HOBO_TEST_WEBSOCKET_COMPOSED,
			ALCHEMY_STACK_NAME: "hobo-websocket-test",
			ALCHEMY_STAGE: "test",
		},
		stdio: ["ignore", "pipe", "pipe"],
	},
);
const workerExited = once(worker, "exit");
let workerLog = "";
for (const output of [worker.stdout, worker.stderr])
	output.on("data", (chunk) => {
		workerLog = (workerLog + String(chunk)).slice(-20_000);
	});
const client = createClient({ endpoint: engine.endpoint, token: engine.token });
let first;
let second;
let third;
let fourth;
let fifth;
async function waitOpen(socket) {
	if (socket.readyState === 1) return;
	await new Promise((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error("socket open timeout")),
			5000,
		);
		socket.addEventListener(
			"open",
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
		socket.addEventListener(
			"error",
			() => {
				clearTimeout(timer);
				reject(new Error("socket open failed"));
			},
			{ once: true },
		);
		if (socket.readyState === 1) {
			clearTimeout(timer);
			resolve();
		}
	});
}
function nextMessage(socket) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error("message timeout")),
			10_000,
		);
		socket.addEventListener(
			"message",
			(event) => {
				clearTimeout(timer);
				resolve(event.data);
			},
			{ once: true },
		);
	});
}
async function waitReady(socket) {
	const message = nextMessage(socket);
	const [, ready] = await Promise.all([waitOpen(socket), message]);
	if (ready !== "ready")
		throw new Error(`unexpected ready message: ${String(ready)}`);
}
let failure;
try {
	const handle = client.websocket.getOrCreate(["room"]);
	const deadline = Date.now() + 30_000;
	for (;;) {
		try {
			first = await handle.webSocket();
			await waitReady(first);
			break;
		} catch (error) {
			first?.close();
			if (
				worker.exitCode !== null ||
				worker.signalCode !== null ||
				Date.now() >= deadline
			)
				throw new Error(`Rivet worker unavailable: ${workerLog}`, {
					cause: error,
				});
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}
	second = await handle.webSocket();
	await waitReady(second);
	const received = nextMessage(second);
	first.send("hello");
	const message = await received;
	if (message !== "hello")
		throw new Error(`unexpected broadcast: ${String(message)}`);
	third = await handle.webSocket();
	await waitReady(third);
	fourth = await handle.webSocket();
	await waitReady(fourth);
	fifth = await handle.webSocket();
	const rejected = new Promise((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error("capacity close timeout")),
			10_000,
		);
		fifth.addEventListener(
			"close",
			(event) => {
				clearTimeout(timer);
				resolve(event.code);
			},
			{ once: true },
		);
	});
	if ((await rejected) !== 1011)
		throw new Error(
			"capacity did not reject the extra native socket with HTTP 503",
		);
	if (!workerLog.includes("Rivet node bootstrap starting"))
		throw new Error("Alchemy's Rivet node bootstrap did not start");
	if (
		process.env.HOBO_TEST_WEBSOCKET_COMPOSED !== "yes" &&
		!workerLog.includes("native-websocket-pool-built")
	)
		throw new Error("the native WebSocket pool layer did not run");
} catch (error) {
	failure = error;
} finally {
	first?.close();
	second?.close();
	third?.close();
	fourth?.close();
	fifth?.close();
	await Promise.race([
		Promise.allSettled([client.dispose()]),
		new Promise((resolve) => setTimeout(resolve, 3000)),
	]);
	if (worker.exitCode === null && worker.signalCode === null)
		worker.kill("SIGTERM");
	const killer = setTimeout(() => worker.kill("SIGKILL"), 3000);
	await workerExited;
	clearTimeout(killer);
	await engine.stop();
}
if (failure) {
	await new Promise((resolve) =>
		process.stderr.write(`${String(failure)}\n${workerLog}\n`, resolve),
	);
	process.exit(1);
}
await new Promise((resolve) =>
	process.stdout.write("rivet-websocket-live-ok\n", resolve),
);
process.exit(0);
