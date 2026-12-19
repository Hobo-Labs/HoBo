import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { HttpTransport, TransportRequest } from "@hobo/core";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { expect } from "vitest";

const PACT_PATH = fileURLToPath(
	new URL(
		"../../contracts/provider-vercel-git-and-preflight.pact.json",
		import.meta.url,
	),
);

export const GIT_AND_PREFLIGHT_PACT = parsePactDocument(
	JSON.parse(readFileSync(PACT_PATH, "utf8")),
	PACT_PATH,
);

const open: PactWorld[] = [];

export interface RecordedPactWorld {
	readonly world: PactWorld;
	readonly calls: TransportRequest[];
	readonly transport: HttpTransport;
}

export function recordedPactWorld(
	lifecycle?: PactLifecycle,
): RecordedPactWorld {
	const world = pactBackedTransport(
		GIT_AND_PREFLIGHT_PACT,
		lifecycle ? { lifecycle } : {},
	);
	open.push(world);
	const calls: TransportRequest[] = [];
	const transport: HttpTransport = async (call) => {
		calls.push(call);
		return world.transport(call);
	};
	return { world, calls, transport };
}

export function expectPactWorldsHonoured(): void {
	for (const finished of open.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
}

export function discardPactWorld(world: PactWorld): void {
	const index = open.indexOf(world);
	if (index >= 0) open.splice(index, 1);
}
