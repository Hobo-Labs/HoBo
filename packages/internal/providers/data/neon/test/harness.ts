import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { type SecretRef, SecretValue } from "@hobo/manifest-bindings";
import { parseSecretRef } from "@hobo/secrets-locators";
import {
	type PactDocument,
	parsePactDocument,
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
import {
	createInMemoryIdempotencyStore,
	type IdempotencyStore,
} from "../src/client.js";
import type {
	SecretCustodyPort,
	SecretCustodyScope,
	SecretResolverPort,
} from "../src/custody.js";
import type {
	ProcessResult,
	ProcessRunner,
	ProcessRunOptions,
} from "../src/migration.js";
import type {
	NeonTransport,
	TransportRequest,
	TransportResponse,
} from "../src/transport.js";

export function fixture(name: string): string {
	return readFileSync(
		fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)),
		"utf8",
	);
}

const PACT_PATH = fileURLToPath(
	new URL("../contracts/provider-neon-boundary.pact.json", import.meta.url),
);

export const NEON_PACT: PactDocument = parsePactDocument(
	JSON.parse(readFileSync(PACT_PATH, "utf8")),
	PACT_PATH,
);

export const NEON_INTERACTIONS = {
	created:
		"create a claimable database with an unauthenticated referrer-tagged request",
	unclaimed: "observe an unclaimed database",
	claiming: "observe a database that is mid-claim",
	claimed:
		"observe a claimed database, whose connection string the API no longer returns",
	missingReferrer: "reject a create with a missing referrer",
	ambiguousCreate:
		"an ambiguous create failure, which the driver must never resolve by creating a second database",
} as const;

export type NeonInteraction = keyof typeof NEON_INTERACTIONS;

export function recordedBody(interaction: NeonInteraction): string {
	const description = NEON_INTERACTIONS[interaction];
	const recorded = NEON_PACT.interactions.find(
		(candidate) => candidate.description === description,
	);
	if (recorded === undefined)
		throw new Error(`the Neon pact no longer records "${description}"`);
	return JSON.stringify(recorded.response.body);
}

const CREATE = "POST /api/v1/database";
const OBSERVE = "GET /api/v1/database/01999999-0000-7000-8000-000000000001";

export type NeonApiState =
	| "unclaimed"
	| "claiming"
	| "claimed"
	| "create-fails";

const NEON_LIFECYCLE: Omit<PactLifecycle, "initial"> = {
	created: "unclaimed",
	creates: [CREATE],
	answers: {
		unclaimed: {
			[CREATE]: NEON_INTERACTIONS.created,
			[OBSERVE]: NEON_INTERACTIONS.unclaimed,
		},
		claiming: { [OBSERVE]: NEON_INTERACTIONS.claiming },
		claimed: { [OBSERVE]: NEON_INTERACTIONS.claimed },
		"create-fails": { [CREATE]: NEON_INTERACTIONS.ambiguousCreate },
	},
	transitions: {},
};

export type NeonApi = {
	readonly transport: NeonTransport;
	readonly world: PactWorld;
	readonly chaos: ChaosTransport;
	readonly fetchImpl: typeof globalThis.fetch;
	readonly requests: readonly TransportRequest[];
	readonly posts: readonly TransportRequest[];
	readonly gets: readonly TransportRequest[];
};

const openedApis: { api: NeonApi; faults: number }[] = [];

export function neonApi(
	options: {
		readonly state?: NeonApiState;
		readonly faults?: readonly ChaosInjection[];
	} = {},
): NeonApi {
	const world = pactBackedTransport(NEON_PACT, {
		lifecycle: { ...NEON_LIFECYCLE, initial: options.state ?? "unclaimed" },
	});
	const chaos = chaosTransport(world.transport, options.faults ?? []);
	const issued = () => chaos.calls.filter(isNeonRequest);
	const api: NeonApi = {
		transport: { request: (request) => chaos.transport(request) },
		world,
		chaos,
		fetchImpl: fetchFromTransport(chaos.transport),
		get requests() {
			return issued();
		},
		get posts() {
			return issued().filter((request) => request.method === "POST");
		},
		get gets() {
			return issued().filter((request) => request.method === "GET");
		},
	};
	openedApis.push({ api, faults: options.faults?.length ?? 0 });
	return api;
}

function isNeonRequest<T extends { readonly method: string }>(
	request: T,
): request is T & TransportRequest {
	return request.method === "GET" || request.method === "POST";
}

export function verifyNeonApisHonouredPact(): void {
	for (const { api, faults } of openedApis.splice(0)) {
		expect(api.world.countUnmatched()).toBe(0);
		expect(api.world.fidelityViolations()).toEqual([]);
		expect(api.chaos.fired).toHaveLength(faults);
	}
}

export type StubExchange = {
	readonly status: number;
	readonly body: string;
	readonly headers?: Readonly<Record<string, string>>;
};

export type StubTransport = NeonTransport & {
	readonly requests: readonly TransportRequest[];
	readonly posts: readonly TransportRequest[];
	readonly gets: readonly TransportRequest[];
};

export function createStubTransport(
	exchanges: readonly StubExchange[],
): StubTransport {
	const requests: TransportRequest[] = [];
	const queue = [...exchanges];
	return {
		get requests() {
			return requests;
		},
		get posts() {
			return requests.filter((request) => request.method === "POST");
		},
		get gets() {
			return requests.filter((request) => request.method === "GET");
		},
		async request(request: TransportRequest): Promise<TransportResponse> {
			requests.push(request);
			const next = queue.shift();
			if (next === undefined) {
				throw new Error(
					`stub transport ran out of exchanges at ${request.method} ${request.url}`,
				);
			}
			return {
				status: next.status,
				headers: next.headers ?? {},
				body: next.body,
			};
		},
	};
}

export type StubCustody = SecretCustodyPort &
	SecretResolverPort & {
		readonly deposits: readonly {
			readonly ref: string;
			readonly scope: SecretCustodyScope;
		}[];
	};

/** In-memory custody. Values are held here so tests can prove they left. */
export function createStubCustody(): StubCustody {
	const values = new Map<string, string>();
	const deposits: { ref: string; scope: SecretCustodyScope }[] = [];
	let counter = 0;
	return {
		get deposits() {
			return deposits;
		},
		async deposit(value: string, scope: SecretCustodyScope): Promise<string> {
			counter += 1;
			const ref = `hobo-secret://test-vault/${scope.providerId}/secret-${counter}#value`;
			values.set(ref, value);
			deposits.push({ ref, scope });
			return ref;
		},
		async resolve(ref: SecretRef): Promise<SecretValue> {
			const value = values.get(ref);
			if (value === undefined) throw new Error("unknown secret ref");
			return new SecretValue(parseSecretRef(ref), value);
		},
	};
}

export type RecordedRun = {
	readonly argv: readonly string[];
	readonly options: ProcessRunOptions;
};

export type StubRunner = ProcessRunner & {
	readonly runs: readonly RecordedRun[];
};

export function createStubRunner(
	result: ProcessResult = { code: 0, stdout: "", stderr: "" },
): StubRunner {
	const runs: RecordedRun[] = [];
	return {
		get runs() {
			return runs;
		},
		async run(argv, options) {
			runs.push({ argv: [...argv], options });
			return result;
		},
	};
}

export function recordedCreateStore(idempotencyKey: string): IdempotencyStore {
	return createInMemoryIdempotencyStore([
		{
			key: idempotencyKey,
			state: "created",
			ref: "hobo-test",
			attemptedAtMs: FIXTURE_NOW_MS,
			databaseId: FIXTURE_DATABASE_ID,
		},
	]);
}

export function fixedClock(startMs: number): () => number {
	return () => startMs;
}

export const FIXTURE_NOW_MS = Date.parse("2026-08-08T13:00:00.000Z");
export const FIXTURE_DATABASE_ID = "01999999-0000-7000-8000-000000000001";
