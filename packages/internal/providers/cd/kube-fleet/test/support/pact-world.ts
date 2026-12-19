import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HttpTransport, JsonObject } from "@hobo/core";
import {
	type PactDocument,
	type PactInteraction,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import {
	type ChaosInjection,
	type ChaosTransport,
	chaosTransport,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { expect } from "vitest";
import {
	arrayAt,
	isJsonObject,
	objectsOf,
	parseJsonText,
	stringAt,
} from "../../src/json.js";

const pactsDir = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../contracts/pacts",
);

export type KubeFleetPact =
	| "cd_kube_fleet_ocm"
	| "cd_kube_fleet_karmada"
	| "cd_kube_fleet_cluster_profiles"
	| "cd_kube_fleet_member_deployments";

export function loadKubeFleetPact(
	name: KubeFleetPact,
	states: readonly string[],
): PactDocument {
	const file = path.join(pactsDir, `${name}.pact.json`);
	const raw = parseJsonText(readFileSync(file, "utf8"));
	if (!isJsonObject(raw)) throw new Error(`${file} is not a pact document`);
	const document: JsonObject = raw;
	const interactions = objectsOf(arrayAt(document, "interactions")).filter(
		(interaction) =>
			objectsOf(arrayAt(interaction, "providerStates")).some((state) =>
				states.includes(stringAt(state, "name") ?? ""),
			),
	);
	if (interactions.length === 0)
		throw new Error(`${file} records no interaction in ${states.join(", ")}`);
	return parsePactDocument({ ...document, interactions }, file);
}

export const requestLine = (
	request: Readonly<{ method: string; path: string }>,
): string => `${request.method} ${request.path}`;

export function recordedOrder(pact: PactDocument): string[] {
	return pact.interactions.map((interaction: PactInteraction) =>
		requestLine(interaction.request),
	);
}

export type PactReplay = Readonly<{
	world: PactWorld;
	chaos: ChaosTransport;
	http: HttpTransport;
}>;

export type PactReplays = Readonly<{
	open(
		pact: PactDocument,
		options?: Readonly<{ faults?: readonly ChaosInjection[] }>,
	): PactReplay;
	assertHonoured(): void;
}>;

export function pactReplays(): PactReplays {
	const opened: Array<Readonly<{ replay: PactReplay; faults: number }>> = [];
	return {
		open(pact, options = {}) {
			const world = pactBackedTransport(pact);
			const chaos = chaosTransport(world.transport, options.faults ?? []);
			const replay = { world, chaos, http: chaos.transport };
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
