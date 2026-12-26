import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HttpTransport } from "@hobo/core";
import {
	type PactDocument,
	type PactRequest,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { expect } from "vitest";
import type {
	OnePasswordItem,
	OnePasswordItemCreateParams,
	OnePasswordSdkClient,
} from "../../src/index.js";

const pactFile = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../contracts/pacts/1password-sdk.pact.json",
);

export const VAULT_ID = "abcdefghijklmnopqrstuvwxyz";

export const STATES = {
	empty: `vault ${VAULT_ID} is empty`,
	holds: `vault ${VAULT_ID} holds HOBO_CI_VALKEY_URL as item itemaaaaaaaaaaaaaaaaaaaaa1`,
	updated: `vault ${VAULT_ID} holds HOBO_CI_VALKEY_URL as item itemaaaaaaaaaaaaaaaaaaaaa1 at version 2`,
	claimed: `vault ${VAULT_ID} holds HOBO_CD_CLAIM_1 as item itemaaaaaaaaaaaaaaaaaaaaa3`,
	raced: `vault ${VAULT_ID} holds HOBO_CD_CLAIM_1 twice, as items itemaaaaaaaaaaaaaaaaaaaaa4 and itemaaaaaaaaaaaaaaaaaaaaa5`,
	settled: `vault ${VAULT_ID} holds HOBO_CD_CLAIM_1 as item itemaaaaaaaaaaaaaaaaaaaaa4`,
	dated: `vault ${VAULT_ID} holds HOBO_CI_VALKEY_URL twice, as items itemlater and itemearlier`,
	ownerMade: `vault ${VAULT_ID} holds HOBO_CI_VALKEY_URL as item itemowner, which the owner made`,
	undated: `vault ${VAULT_ID} holds HOBO_CI_VALKEY_URL three times, as item itemundated without a creation time too`,
} as const;

export function loadOnePasswordPact(states: readonly string[]): PactDocument {
	const raw: { interactions: { providerState?: string }[] } = JSON.parse(
		readFileSync(pactFile, "utf8"),
	);
	const document = parsePactDocument(raw, pactFile);
	const interactions = document.interactions.filter((_, index) =>
		states.includes(raw.interactions[index]?.providerState ?? ""),
	);
	if (interactions.length === 0)
		throw new Error(`the pact records nothing in ${states.join(", ")}`);
	return { ...document, interactions };
}

class SdkNotFound extends Error {}

type SdkCallArguments =
	| OnePasswordItem
	| OnePasswordItemCreateParams
	| Readonly<{ vaultId: string; itemId?: string }>;

export function sdkClient(transport: HttpTransport): OnePasswordSdkClient {
	async function send(call: string, body: SdkCallArguments): Promise<string> {
		const response = await transport({
			method: "POST",
			url: `https://sdk.1password.invalid/sdk/items.${call}`,
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
			timeoutMs: 5_000,
			maxResponseBytes: 64 * 1024,
		});
		if (response.status === 404) throw new SdkNotFound("item not found");
		if (response.status !== 200) throw new Error("unexpected status");
		return response.body;
	}
	return {
		items: {
			list: async (vaultId) => JSON.parse(await send("list", { vaultId })),
			get: async (vaultId, itemId) =>
				JSON.parse(await send("get", { vaultId, itemId })),
			create: async (params) => JSON.parse(await send("create", params)),
			put: async (item) => JSON.parse(await send("put", item)),
			delete: async (vaultId, itemId) => {
				await send("delete", { vaultId, itemId });
			},
		},
	};
}

export type OnePasswordReplay = Readonly<{
	world: PactWorld;
	client: OnePasswordSdkClient;
}>;

export function onePasswordReplays() {
	const opened: PactWorld[] = [];
	return {
		open(
			states: readonly string[],
			options: Readonly<{
				lifecycle?: PactLifecycle;
				wrap?: (transport: HttpTransport) => HttpTransport;
			}> = {},
		): OnePasswordReplay {
			const world = pactBackedTransport(
				loadOnePasswordPact(states),
				options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle },
			);
			opened.push(world);
			return {
				world,
				client: sdkClient(options.wrap?.(world.transport) ?? world.transport),
			};
		},
		assertHonoured() {
			for (const world of opened.splice(0)) {
				expect(world.countUnmatched()).toBe(0);
				expect(world.fidelityViolations()).toEqual([]);
			}
		},
	};
}

export const callLine = (request: PactRequest): string =>
	`${request.method} ${request.path}`;
