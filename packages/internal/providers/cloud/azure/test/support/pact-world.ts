import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	type HttpTransport,
	parseResolveRequest,
	type TransportRequest,
} from "@hobo/core";
import {
	type PactDocument,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { expect } from "vitest";
import { guardedAzureTransport } from "../../src/index.js";

export const AZURE_PACT_TOKEN = "hobo.arm.bearer.token.0123456789abcdefghij";

export const { owner: AZURE_PACT_OWNER } = parseResolveRequest({
	ref: { slot: "kv", productId: "azure.pact/v1", logicalId: "owner" },
	desired: {},
	credentialRef: "owner://AZURE_ARM_ACCESS_TOKEN",
	owner: `sha256:${"a1".repeat(32)}`,
});

function loadPact(name: string): PactDocument {
	const path = fileURLToPath(
		new URL(`../../contracts/${name}.pact.json`, import.meta.url),
	);
	return parsePactDocument(JSON.parse(readFileSync(path, "utf8")), path);
}

export const AZURE_ARM_PACT = loadPact("provider-azure-arm");

export function pactInState(state: string): PactDocument {
	const interactions = AZURE_ARM_PACT.interactions.filter((interaction) =>
		interaction.description.startsWith(`${state}: `),
	);
	if (interactions.length === 0)
		throw new Error(`the pact records no interaction in state ${state}`);
	return { ...AZURE_ARM_PACT, interactions };
}

const worlds: PactWorld[] = [];

export function azureWorld(
	state: string,
	lifecycle?: PactLifecycle,
): PactWorld {
	const world = pactBackedTransport(
		pactInState(state),
		lifecycle === undefined ? {} : { lifecycle },
	);
	worlds.push(world);
	return world;
}

export function putCreates(selector: string): PactLifecycle {
	return {
		initial: "absent",
		created: "present",
		creates: [`PUT ${selector}`],
		identity: "client-supplied",
		transitions: {
			[`PUT ${selector}`]: "present",
			[`DELETE ${selector}`]: "absent",
		},
		answers: {},
	};
}

export function presentAnswers(
	lifecycle: PactLifecycle,
	answers: Readonly<Record<string, string>>,
): PactLifecycle {
	return { ...lifecycle, answers: { present: answers } };
}

export function assertWorldsHonouredThePact(): void {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
}

export interface RecordedCall {
	readonly method: string;
	readonly path: string;
	readonly apiVersion: string | null;
	readonly body: string | undefined;
	readonly headers: Readonly<Record<string, string>>;
}

export interface Arm {
	readonly transport: HttpTransport;
	readonly calls: readonly RecordedCall[];
	countOf(method: string, path: string): number;
}

export function observedArm(inner: HttpTransport): Arm {
	const calls: RecordedCall[] = [];
	const recording: HttpTransport = (request: TransportRequest) => {
		const url = new URL(request.url);
		calls.push({
			method: request.method,
			path: url.pathname,
			apiVersion: url.searchParams.get("api-version"),
			body: request.body,
			headers: request.headers,
		});
		return inner(request);
	};
	return {
		transport: guardedAzureTransport(recording),
		calls,
		countOf(method, path) {
			return calls.filter(
				(call) => call.method === method && call.path === path,
			).length;
		},
	};
}

export function pollsInProgressFirst(
	pending: number,
	operationPath: string,
	running: PactWorld,
	settled: PactWorld,
): HttpTransport {
	let polls = 0;
	return (request) => {
		const isPoll =
			request.method === "GET" &&
			new URL(request.url).pathname === operationPath;
		if (!isPoll) return settled.transport(request);
		polls += 1;
		return polls <= pending
			? running.transport(request)
			: settled.transport(request);
	};
}
