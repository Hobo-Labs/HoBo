import { setTimeout as pause } from "node:timers/promises";
import { localContainer } from "./container.js";
import type { DeveloperExample, OpenStore } from "./example.js";

const readyWithinMs = 60_000;

async function connectWhenReady<Store>(
	connect: () => Promise<OpenStore<Store>>,
	signal?: AbortSignal,
) {
	const deadline = Date.now() + readyWithinMs;
	for (;;) {
		signal?.throwIfAborted();
		try {
			return await connect();
		} catch (error) {
			if (Date.now() > deadline) throw error;
			await pause(250, undefined, signal && { signal });
		}
	}
}

export function localStore<Store>(
	example: DeveloperExample<Store>,
	place = { name: `hobo-${example.id}`, port: example.storePort },
) {
	const container = localContainer(example.container, place);
	return {
		...container,
		async start(signal?: AbortSignal) {
			const { undo, url } = await container.start();
			try {
				return await connectWhenReady(() => example.connect(url), signal);
			} catch (error) {
				await undo();
				throw error;
			}
		},
	};
}
