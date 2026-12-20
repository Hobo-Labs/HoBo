import { epochMs, positiveQuantity } from "@hobo/core/measure";
import type { Agent37Client } from "@hobo/runners-agent37";
import {
	type Agent37SandboxPool,
	createAgent37SandboxDriver,
} from "../src/agent37-sandbox.js";

declare const client: Agent37Client;
const sized: Agent37SandboxPool = {
	template: "agent37-ubuntu",
	type: "vm",
	cpu: positiveQuantity(4),
	memory: positiveQuantity(8),
	disk: positiveQuantity(20),
	idleTimeoutSeconds: positiveQuantity(300),
};

export function agent37SizesAndClocksMustBeParsed() {
	// @ts-expect-error
	const vcpus: Agent37SandboxPool = { ...sized, cpu: 4 };
	// @ts-expect-error
	const memory: Agent37SandboxPool = { ...sized, memory: Number.NaN };
	// @ts-expect-error
	const disk: Agent37SandboxPool = { ...sized, disk: 0.5 };
	// @ts-expect-error
	const idle: Agent37SandboxPool = { ...sized, idleTimeoutSeconds: 300 };
	// @ts-expect-error
	createAgent37SandboxDriver({ client, pool: sized, now: () => Date.now() });
	createAgent37SandboxDriver({
		client,
		pool: sized,
		now: () => epochMs(Date.now()),
	});
	return [vcpus, memory, disk, idle];
}
