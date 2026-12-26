import { setTimeout as pause } from "node:timers/promises";
import { localContainer } from "./container.js";
import type { DeveloperExample, OpenStore } from "./example.js";

const readyWithinMs = 60_000;

export class StoreNotReady extends Error {}

export const checkPlace = <Store>(example: DeveloperExample<Store>) => ({
	name: `hobo-${example.id}-check`,
	port: example.storePort + 10,
});

export function localStore<Store>(
	example: DeveloperExample<Store>,
	place = { name: `hobo-${example.id}`, port: example.storePort },
) {
	const container = localContainer(example.container, place);

	const connectWhenReady = async (
		url: string,
		signal?: AbortSignal,
	): Promise<OpenStore<Store>> => {
		const deadline = Date.now() + readyWithinMs;
		for (;;) {
			signal?.throwIfAborted();
			try {
				return await example.connect(url);
			} catch {
				if (Date.now() > deadline || !(await container.isRunning()))
					throw new StoreNotReady(
						`The store didn’t start. Its last messages:\n${await container.lastLogLines()}\nTo delete its data and start again, run the reset command.`,
					);
				await pause(250, undefined, signal && { signal });
			}
		}
	};

	return {
		...container,
		async start(signal?: AbortSignal) {
			const { undo, url } = await container.start(signal);
			try {
				return await connectWhenReady(url, signal);
			} catch (error) {
				await undo();
				signal?.throwIfAborted();
				throw error;
			}
		},
	};
}
