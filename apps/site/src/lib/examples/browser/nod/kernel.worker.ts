import {
	bundledBoot,
	bundledKernelUrl,
	createKernel,
	type KernelHandle,
	openDataDisk,
} from "unkernel/web";
import { holdDisk } from "../disk-lock.js";
import { moduleWorker } from "../module-worker.js";
import {
	deployNod,
	ingressPort,
	type NodAssets,
	nodDisk,
	type Pinned,
	runtimeAssets,
	stopNod,
} from "./guest.js";
import { type HarnessAssets, harnessStarter } from "./harness/start.js";
import { type DistroImage, imageDisk } from "./image.js";
import type {
	HostMessage,
	ModelReply,
	ModelRequest,
	WorkerMessage,
} from "./messages.js";
import { modelBackend } from "./model-net.js";
import { modelId, type Turn } from "./model-route.js";
import { type Harnesses, modelRouter } from "./model-router.js";
import { type ModelChoice, parseRoute } from "./models.js";
import type { ProxyReply, ProxyRequest } from "./protocol.js";
import { selectModel } from "./select-model.js";

declare const self: DedicatedWorkerGlobalScope;

const post = (message: WorkerMessage, transfer: Transferable[] = []) =>
	self.postMessage(message, transfer);
const generations = new Map<
	string,
	{ text: (piece: string) => void; done: (error?: string) => void }
>();
let model: Worker | undefined;
let machine: KernelHandle | undefined;
let choice: ModelChoice = { connections: [] };
let ready = false;
let switching = Promise.resolve();
let harness: Harnesses | undefined;

async function startHarness() {
	const id = parseRoute(choice.selected ?? "")?.harness;
	if (id) await harness?.start(id);
}

function switchModel(refresh = true) {
	if (!ready) return;
	switching = switching
		.then(async () => {
			if (machine)
				await selectModel(machine, choice.selected ?? modelId, refresh);
			void startHarness().catch(() => undefined);
		})
		.catch((error) =>
			post({
				type: "harness",
				text: error instanceof Error ? error.message : "Nod kept its model.",
			}),
		);
}

function hex(buffer: ArrayBuffer) {
	return Array.from(new Uint8Array(buffer), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

async function download(name: string, asset: Pinned) {
	const cache = await caches.open("hobo-nod-assets-v1");
	const url = new URL(asset.url, import.meta.url).href;
	const cached = await cache.match(url);
	const response = cached ?? (await fetch(url, { credentials: "omit" }));
	if (!response.ok) throw new Error(`Could not download ${name}.`);
	const bytes = await response.arrayBuffer();
	if (hex(await crypto.subtle.digest("SHA-256", bytes)) !== asset.sha256) {
		await cache.delete(url);
		throw new Error(`Could not verify ${name}. Try again.`);
	}
	if (!cached) await cache.put(url, new Response(bytes)).catch(() => undefined);
	return new Uint8Array(bytes);
}

function modelWorker() {
	if (model) return model;
	const worker = moduleWorker(new URL("nod-model.js", import.meta.url).href);
	worker.onmessage = ({ data }: MessageEvent<ModelReply>) => {
		if ("progress" in data)
			return post({ type: "model", progress: data.progress });
		const pending = generations.get(data.id);
		if ("text" in data) return pending?.text(data.text);
		pending?.done(data.error);
	};
	worker.onerror = () => {
		for (const pending of generations.values())
			pending.done("The in-tab model could not load.");
		model = undefined;
	};
	model = worker;
	return worker;
}

function generate(
	turns: Turn[],
	maxTokens: number,
	onText: (text: string) => void,
	signal: AbortSignal,
) {
	const id = crypto.randomUUID();
	const worker = modelWorker();
	return new Promise<void>((resolve, reject) => {
		generations.set(id, {
			text: onText,
			done: (error) => {
				generations.delete(id);
				if (error) reject(new Error(error));
				else resolve();
			},
		});
		signal.addEventListener("abort", () => worker.postMessage({ cancel: id }));
		worker.postMessage({ id, turns, maxTokens } satisfies ModelRequest);
	});
}

async function start(memoryMiB: number) {
	post({ type: "step", text: "Starting Linux in this browser…" });
	const manifest = await (
		await fetch(new URL("nod/app.json", import.meta.url), {
			credentials: "omit",
		})
	).json();
	const assets: NodAssets = {
		...runtimeAssets,
		app: {
			url: new URL(`nod/${manifest.url}`, import.meta.url).href,
			sha256: manifest.sha256,
			revision: manifest.revision,
		},
	};
	const distro: DistroImage = manifest.distro;
	const harnesses: HarnessAssets = manifest.harnesses;
	const kernel = await WebAssembly.compileStreaming(fetch(bundledKernelUrl));
	const template = bundledBoot(kernel).datadisk;
	if (!template) throw new Error("The Linux disk template is missing.");
	await holdDisk(nodDisk, () =>
		post({
			type: "step",
			text: "Nod is open in another tab. Close it there to run it here.",
		}),
	);
	const disk = await openDataDisk({
		backend: "opfs",
		template,
		name: nodDisk,
		size: 4 * 1024 * 1024 * 1024,
	});
	if (!disk.persistent)
		throw new Error(
			"Allow this site to store data so Nod can keep your chats.",
		);
	machine = await createKernel({
		kernel,
		distro: imageDisk(distro, (part) =>
			download("distro", { ...part, url: `nod/${part.url}` }),
		),
		disks: [disk],
		memoryMiB,
		aslr: true,
		net: modelBackend(
			modelRouter({
				choice: () => choice,
				generate,
				harness: async (...call) => {
					if (!harness) throw new Error("Nod is still starting.");
					return harness.ask(...call);
				},
				fetcher: (...call) => fetch(...call),
			}),
		),
	});
	harness = harnessStarter(
		machine,
		harnesses,
		(name, asset) => download(name, { ...asset, url: `nod/${asset.url}` }),
		(text) => post({ type: "harness", text }),
	);
	await deployNod(machine, assets, download, (text) =>
		post({ type: "step", text }),
	);
	ready = true;
	switchModel(choice.connections.length > 0);
	await switching;
	post({ type: "ready" });
}

async function forward(request: ProxyRequest, port: MessagePort) {
	const reply = (message: ProxyReply, transfer: Transferable[] = []) =>
		port.postMessage(message, transfer);
	if (!machine) return reply({ type: "error", message: "Nod is not running." });
	try {
		const response = await machine.fetch(
			`http://127.0.0.1:${ingressPort}${request.path}`,
			{
				method: request.method,
				headers: request.headers,
				body: request.body,
			},
		);
		const headers = [...response.headers];
		reply({ type: "head", status: response.status, headers });
		if (response.body)
			for await (const bytes of response.body) {
				const chunk = bytes.slice();
				reply({ type: "chunk", bytes: chunk }, [chunk.buffer]);
			}
		reply({ type: "end" });
	} catch (error) {
		reply({
			type: "error",
			message: error instanceof Error ? error.message : "Nod did not answer.",
		});
	}
}

self.onmessage = ({ data, ports }: MessageEvent<HostMessage>) => {
	if (data.type === "start")
		return void start(data.memoryMiB).catch((error) =>
			post({
				type: "error",
				message:
					error instanceof Error ? error.message : "Nod could not start.",
			}),
		);
	if (data.type === "models") {
		choice = data.choice;
		return switchModel();
	}
	if (data.type === "connect" && ports[0]) {
		const port = ports[0];
		port.onmessage = (event: MessageEvent<ProxyRequest>) => {
			if (event.ports[0]) void forward(event.data, event.ports[0]);
		};
		return;
	}
	if (data.type === "stop" && machine) {
		const running = machine;
		machine = undefined;
		ready = false;
		void (async () => {
			let failed = false;
			for (const step of [
				() => stopNod(running),
				() => running.sync(),
				() => running.stop(),
			]) {
				try {
					await step();
				} catch {
					failed = true;
				}
			}
			post(
				failed
					? {
							type: "stopped",
							error: "Nod could not save its data before stopping.",
						}
					: { type: "stopped" },
			);
		})();
	}
};
