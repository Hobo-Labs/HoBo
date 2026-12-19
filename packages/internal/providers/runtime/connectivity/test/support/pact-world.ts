import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { HttpTransport, TransportRequest } from "@hobo/core";
import {
	type PactDocument,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import {
	type ChaosInjection,
	type ChaosTransport,
	chaosTransport,
	fetchFromTransport,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, expect } from "vitest";

export function loadPact(fileName: string): PactDocument {
	const file = fileURLToPath(
		new URL(`../../contracts/pacts/${fileName}`, import.meta.url),
	);
	return parsePactDocument(JSON.parse(readFileSync(file, "utf8")), file);
}

export interface PactReplay {
	readonly world: PactWorld;
	readonly chaos: ChaosTransport;
	readonly fetchImpl: typeof fetch;
	readonly calls: readonly TransportRequest[];
}

export function replay(
	pact: PactDocument,
	faults: readonly ChaosInjection[] = [],
): PactReplay {
	const world = pactBackedTransport(pact);
	const chaos = chaosTransport(world.transport, faults);
	const calls: TransportRequest[] = [];
	const recorded: HttpTransport = (request) => {
		calls.push(request);
		return chaos.transport(request);
	};
	return { world, chaos, calls, fetchImpl: fetchFromTransport(recorded) };
}

export function checkedReplays(pact: PactDocument) {
	const opened: { replay: PactReplay; faults: number }[] = [];
	afterEach(() => {
		for (const { replay: finished, faults } of opened.splice(0)) {
			expect(finished.world.countUnmatched()).toBe(0);
			expect(finished.world.fidelityViolations()).toEqual([]);
			expect(finished.chaos.fired).toHaveLength(faults);
		}
	});
	return (faults: readonly ChaosInjection[] = []): PactReplay => {
		const opening = replay(pact, faults);
		opened.push({ replay: opening, faults: faults.length });
		return opening;
	};
}
