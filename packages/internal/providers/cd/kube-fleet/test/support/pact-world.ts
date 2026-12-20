import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HttpTransport, JsonObject } from "@hobo/core";
import {
	type PactDocument,
	type PactInteraction,
	type PactRequest,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import {
	type ChaosInjection,
	type ChaosTransport,
	chaosTransport,
	type PactLifecycle,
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

type PactFile = Readonly<{ file: string; document: JsonObject }>;

const pactFiles = new Map<KubeFleetPact, PactFile>();

function readPact(name: KubeFleetPact): PactFile {
	const cached = pactFiles.get(name);
	if (cached !== undefined) return cached;
	const file = path.join(pactsDir, `${name}.pact.json`);
	const raw = parseJsonText(readFileSync(file, "utf8"));
	if (!isJsonObject(raw)) throw new Error(`${file} is not a pact document`);
	const read = { file, document: raw };
	pactFiles.set(name, read);
	return read;
}

function emptyPact(name: KubeFleetPact): PactDocument {
	const { file, document } = readPact(name);
	return { ...parsePactDocument(document, file), interactions: [] };
}

export function loadKubeFleetPact(
	name: KubeFleetPact,
	states: readonly string[],
): PactDocument {
	const { file, document } = readPact(name);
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

const readsHubState = (interaction: PactInteraction): boolean =>
	interaction.request.method === "GET";

export function recordedLifecycle(
	pact: PactDocument,
): PactLifecycle | undefined {
	const initial = "as recorded";
	const answers: Record<string, Record<string, string>> = {};
	const transitions: Record<string, string> = {};
	const answered = new Set<string>();
	let lastWrite: PactInteraction | undefined;
	let lastState = initial;
	for (const interaction of pact.interactions) {
		const selector = requestLine(interaction.request);
		if (!readsHubState(interaction)) {
			lastWrite = interaction;
			continue;
		}
		if (!answered.has(selector)) {
			answered.add(selector);
			continue;
		}
		if (lastWrite === undefined)
			throw new Error(
				`${interaction.description} answers ${selector} again with no write recorded before it`,
			);
		const trigger = requestLine(lastWrite.request);
		const state = `after ${lastWrite.description}`;
		const declared = transitions[trigger];
		if (declared !== undefined && declared !== state)
			throw new Error(
				`${trigger} would move the hub to both ${declared} and ${state}`,
			);
		transitions[trigger] = state;
		answers[state] = {
			...(answers[lastState] ?? {}),
			...(answers[state] ?? {}),
			[selector]: interaction.description,
		};
		lastState = state;
	}
	if (Object.keys(transitions).length === 0) return undefined;
	return { initial, created: initial, creates: [], answers, transitions };
}

export type PactReplay = Readonly<{
	world: PactWorld;
	chaos: ChaosTransport;
	http: HttpTransport;
}>;

export type PactReplays = Readonly<{
	open(
		pact: PactDocument,
		options?: Readonly<{
			faults?: readonly ChaosInjection[];
			lifecycle?: PactLifecycle;
		}>,
	): PactReplay;
	assertHonoured(): void;
}>;

export function pactReplays(): PactReplays {
	const opened: Array<Readonly<{ replay: PactReplay; faults: number }>> = [];
	return {
		open(pact, options = {}) {
			const world = pactBackedTransport(
				pact,
				options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle },
			);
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

export type PactHub = Readonly<{
	http: HttpTransport;
	enter(state: string): void;
	calls(): readonly PactRequest[];
	mutatingCalls(): readonly PactRequest[];
}>;

export function pactHub(name: KubeFleetPact, replays: PactReplays): PactHub {
	let current = replays.open(emptyPact(name));
	const opened = [current];
	const calls = (): readonly PactRequest[] =>
		opened.flatMap((replay) => replay.world.calls);
	return {
		http: (request) => current.http(request),
		enter(state) {
			const pact = loadKubeFleetPact(name, [state]);
			const lifecycle = recordedLifecycle(pact);
			current = replays.open(
				pact,
				lifecycle === undefined ? {} : { lifecycle },
			);
			opened.push(current);
		},
		calls,
		mutatingCalls: () => calls().filter((call) => call.method !== "GET"),
	};
}
