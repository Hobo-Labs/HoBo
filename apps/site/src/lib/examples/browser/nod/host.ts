import {
	inspectDevice,
	placementBlocker,
} from "@hobo/cloud-browser-wasm/execution";
import { moduleWorker } from "../module-worker.js";
import type { HostMessage, WorkerMessage } from "./messages.js";
import { portOffer, portRequest } from "./protocol.js";

export type NodProgress = {
	step(text: string): void;
	model(percent: number): void;
};

export type NodPlaces = { assets: string; scope: string };

export type NodSession = {
	url: string;
	ownerKey(): Promise<string>;
	stop(): Promise<void>;
};

const memoryMiB = 1536;

async function deadline<T>(task: Promise<T>, message: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			task,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error(message)), 30000);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

function offerPort(worker: Worker, registration: ServiceWorkerRegistration) {
	const offer = (target: ServiceWorker | null | undefined) => {
		if (!target) return;
		const channel = new MessageChannel();
		try {
			worker.postMessage({ type: "connect" } satisfies HostMessage, [
				channel.port1,
			]);
			target.postMessage(portOffer, [channel.port2]);
		} catch (error) {
			channel.port1.close();
			channel.port2.close();
			throw error;
		}
	};
	const listener = (event: MessageEvent) => {
		if (event.data === portRequest) {
			try {
				offer(
					event.source instanceof ServiceWorker
						? event.source
						: registration.active,
				);
			} catch {}
		}
	};
	navigator.serviceWorker.addEventListener("message", listener);
	try {
		offer(registration.active);
	} catch (error) {
		navigator.serviceWorker.removeEventListener("message", listener);
		throw error;
	}
	return () => navigator.serviceWorker.removeEventListener("message", listener);
}

async function activeWorker(url: string, scope: string) {
	const registration = await deadline(
		navigator.serviceWorker.register(url, { scope }),
		"Nod's page service did not register in time.",
	);
	await deadline(
		registration.update(),
		"Nod's page service did not update in time.",
	).catch(() => undefined);
	const ready =
		registration.installing ?? registration.waiting ?? registration.active;
	if (!ready) throw new Error("Nod's page service could not start.");
	if (ready.state !== "activated")
		await new Promise<void>((resolve, reject) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout>;
			const finish = (error?: Error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				ready.removeEventListener("statechange", changed);
				if (error) reject(error);
				else resolve();
			};
			const changed = () => {
				if (ready.state === "activated") finish();
				else if (ready.state === "redundant")
					finish(new Error("Nod's page service could not start."));
			};
			timer = setTimeout(
				() => finish(new Error("Nod's page service did not start in time.")),
				30000,
			);
			ready.addEventListener("statechange", changed);
			changed();
		});
	return registration;
}

export async function startNod(
	{ assets, scope }: NodPlaces,
	progress: NodProgress,
	signal: AbortSignal,
): Promise<NodSession> {
	const blocker = placementBlocker("oci-arm64", await inspectDevice());
	if (blocker) throw new Error(blocker);
	if (!("serviceWorker" in navigator))
		throw new Error(
			"This browser cannot serve Nod's pages. Try a current Chrome, Edge, Firefox or Safari.",
		);
	if (
		!(await navigator.storage?.persist?.().catch(() => false)) &&
		!(await navigator.storage?.persisted?.())
	)
		progress.step("This browser may clear Nod's data when it needs space.");
	const registration = await activeWorker(`${scope}sw.js`, scope);
	signal.throwIfAborted();
	const worker = moduleWorker(`${assets}browser/nod-kernel.js`);
	const pending: {
		resolve(token: string): void;
		reject(error: Error): void;
		timer: ReturnType<typeof setTimeout>;
	}[] = [];
	let release = () => {};
	let stopped: ((error?: string) => void) | undefined;
	let stopping: Promise<void> | undefined;
	let workerFailure: string | undefined;
	const failClaims = (message: string) => {
		for (const claim of pending.splice(0)) {
			clearTimeout(claim.timer);
			claim.reject(new Error(message));
		}
	};
	let startupTimer: ReturnType<typeof setTimeout> | undefined;
	await new Promise<void>((resolve, reject) => {
		signal.addEventListener("abort", () => reject(signal.reason), {
			once: true,
		});
		startupTimer = setTimeout(
			() =>
				reject(
					new Error(
						"The Linux machine did not start in time. Recent data may not have been saved.",
					),
				),
			3600000,
		);
		worker.onerror = () => {
			const message =
				"The Linux machine stopped unexpectedly. Recent data may not have been saved.";
			workerFailure = message;
			failClaims(message);
			stopped?.(message);
			reject(new Error(message));
		};
		worker.onmessage = ({ data }: MessageEvent<WorkerMessage>) => {
			if (data.type === "step") return progress.step(data.text);
			if (data.type === "model") return progress.model(data.progress);
			if (data.type === "error") {
				workerFailure = data.message;
				failClaims(data.message);
				stopped?.(data.message);
				return reject(new Error(data.message));
			}
			if (data.type === "claim") {
				const claim = pending.shift();
				if (claim) {
					clearTimeout(claim.timer);
					claim.resolve(data.token);
				}
				return;
			}
			if (data.type === "stopped") return stopped?.(data.error);
			try {
				release = offerPort(worker, registration);
				resolve();
			} catch (error) {
				reject(error);
			}
		};
		worker.postMessage({ type: "start", memoryMiB } satisfies HostMessage);
	})
		.finally(() => {
			if (startupTimer !== undefined) clearTimeout(startupTimer);
		})
		.catch((error) => {
			worker.terminate();
			throw error;
		});
	return {
		url: scope,
		ownerKey: () =>
			new Promise<string>((resolve, reject) => {
				if (workerFailure) return reject(new Error(workerFailure));
				const claim = {
					resolve,
					reject,
					timer: setTimeout(() => {
						const index = pending.indexOf(claim);
						if (index >= 0) pending.splice(index, 1);
						reject(new Error("Nod did not return its owner key in time."));
					}, 30000),
				};
				pending.push(claim);
				try {
					worker.postMessage({ type: "claim" } satisfies HostMessage);
				} catch (error) {
					const index = pending.indexOf(claim);
					if (index >= 0) pending.splice(index, 1);
					clearTimeout(claim.timer);
					reject(error);
				}
			}),
		stop: () => {
			if (stopping) return stopping;
			stopping = new Promise<void>((resolve, reject) => {
				let settled = false;
				let timer: ReturnType<typeof setTimeout> | undefined;
				const finish = (error?: Error) => {
					if (settled) return;
					settled = true;
					if (timer !== undefined) clearTimeout(timer);
					stopped = undefined;
					failClaims("Nod stopped before returning its owner key.");
					worker.terminate();
					if (error) reject(error);
					else resolve();
				};
				try {
					release();
					failClaims("Nod stopped before returning its owner key.");
					if (workerFailure) return finish(new Error(workerFailure));
					stopped = (error) =>
						error === undefined ? finish() : finish(new Error(error));
					timer = setTimeout(
						() =>
							finish(
								new Error(
									"Nod did not stop in time. Recent data may not have been saved.",
								),
							),
						90000,
					);
					worker.postMessage({ type: "stop" } satisfies HostMessage);
				} catch (error) {
					finish(error instanceof Error ? error : new Error(String(error)));
				}
			});
			return stopping;
		},
	};
}
