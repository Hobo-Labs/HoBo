import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HttpTransport } from "@hobo/core";
import {
	loadPactDirectory,
	type PactDocument,
} from "@hobo/testing-contract-harness";
import {
	type ChaosInjection,
	type ChaosTransport,
	chaosTransport,
	fetchFromTransport,
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { expect } from "vitest";

const pactsDir = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../contracts/pacts",
);

export type InfisicalPactProvider =
	| "InfisicalApi"
	| "InfisicalAgentVaultApi"
	| "InfisicalOrganizationApi";

export async function loadInfisicalPact(
	provider: InfisicalPactProvider,
): Promise<PactDocument> {
	const found = (await loadPactDirectory(pactsDir)).find(
		(candidate) => candidate.provider.name === provider,
	);
	if (!found) throw new Error(`the ${provider} pact is missing`);
	return found;
}

export type PactReplay = Readonly<{
	world: PactWorld;
	chaos: ChaosTransport;
	fetch: typeof fetch;
}>;

type Opened = Readonly<{ replay: PactReplay; faults: number }>;

export type PactReplays = Readonly<{
	open(
		options?: Readonly<{
			faults?: readonly ChaosInjection[];
			lifecycle?: PactLifecycle;
			wrap?: (transport: HttpTransport) => HttpTransport;
		}>,
	): PactReplay;
	assertHonoured(): void;
}>;

export function pactReplays(pact: () => PactDocument): PactReplays {
	const opened: Opened[] = [];
	return {
		open(options = {}) {
			const world = pactBackedTransport(
				pact(),
				options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle },
			);
			const chaos = chaosTransport(
				options.wrap?.(world.transport) ?? world.transport,
				options.faults ?? [],
			);
			const replay = {
				world,
				chaos,
				fetch: fetchFromTransport(chaos.transport),
			};
			opened.push({ replay, faults: options.faults?.length ?? 0 });
			return replay;
		},
		assertHonoured() {
			for (const { replay, faults } of opened.splice(0)) {
				expect(replay.world.countUnmatched()).toBe(0);
				expect(replay.world.fidelityViolations()).toEqual([]);
				expect(replay.chaos.fired).toHaveLength(faults);
			}
		},
	};
}

export function stateLifecycle(
	initial: string,
	answers: PactLifecycle["answers"] = {},
	transitions: PactLifecycle["transitions"] = {},
): PactLifecycle {
	return {
		initial,
		created: initial,
		creates: [],
		answers,
		transitions,
	};
}
