import {
	inspectDevice,
	placementBlocker,
} from "@hobo/cloud-browser-wasm/execution";
import type { HostMessage, WorkerMessage } from "./messages.js";
import { portOffer, portRequest } from "./protocol.js";

export type NodProgress = {
	step(text: string): void;
	model(percent: number): void;
};

export type NodSession = {
	url: string;
	ownerKey(): Promise<string>;
	stop(): Promise<void>;
};

const memoryMiB = 1536;

function offerPort(worker: Worker, registration: ServiceWorkerRegistration) {
	const offer = (target: ServiceWorker | null | undefined) => {
		if (!target) return;
		const channel = new MessageChannel();
		worker.postMessage({ type: "connect" } satisfies HostMessage, [
			channel.port1,
		]);
		target.postMessage(portOffer, [channel.port2]);
	};
	const listener = (event: MessageEvent) => {
		if (event.data === portRequest)
			offer(
				event.source instanceof ServiceWorker
					? event.source
					: registration.active,
			);
	};
	navigator.serviceWorker.addEventListener("message", listener);
	offer(registration.active);
	return () => navigator.serviceWorker.removeEventListener("message", listener);
}

async function activeWorker(url: string, scope: string) {
	const registration = await navigator.serviceWorker.register(url, { scope });
	await registration.update().catch(() => undefined);
	const ready =
		registration.installing ?? registration.waiting ?? registration.active;
	if (ready && ready.state !== "activated")
		await new Promise<void>((resolve) => {
			ready.addEventListener("statechange", () => {
				if (ready.state === "activated") resolve();
			});
		});
	return registration;
}

export async function startNod(
	base: string,
	progress: NodProgress,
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
	const scope = `${base}nod-app/`;
	const registration = await activeWorker(`${scope}sw.js`, scope);
	const worker = new Worker(`${base}browser/nod-kernel.js`, { type: "module" });
	const pending: ((token: string) => void)[] = [];
	let release = () => {};
	let stopped: (() => void) | undefined;
	await new Promise<void>((resolve, reject) => {
		worker.onerror = () =>
			reject(
				new Error("The Linux machine could not load. Refresh and try again."),
			);
		worker.onmessage = ({ data }: MessageEvent<WorkerMessage>) => {
			if (data.type === "step") return progress.step(data.text);
			if (data.type === "model") return progress.model(data.progress);
			if (data.type === "error") return reject(new Error(data.message));
			if (data.type === "claim") return pending.shift()?.(data.token);
			if (data.type === "stopped") return stopped?.();
			release = offerPort(worker, registration);
			resolve();
		};
		worker.postMessage({ type: "start", memoryMiB } satisfies HostMessage);
	}).catch((error) => {
		worker.terminate();
		throw error;
	});
	return {
		url: scope,
		ownerKey: () =>
			new Promise<string>((resolve) => {
				pending.push(resolve);
				worker.postMessage({ type: "claim" } satisfies HostMessage);
			}),
		stop: () =>
			new Promise<void>((resolve) => {
				release();
				const done = () => {
					worker.terminate();
					resolve();
				};
				stopped = done;
				setTimeout(done, 20000);
				worker.postMessage({ type: "stop" } satisfies HostMessage);
			}),
	};
}
