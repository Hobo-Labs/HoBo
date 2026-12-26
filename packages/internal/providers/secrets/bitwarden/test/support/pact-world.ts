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
import type { BitwardenSdkClient } from "../../src/index.js";

const pactFile = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../contracts/pacts/bitwarden-sdk.pact.json",
);

export const ORGANIZATION_ID = "11111111-1111-4111-8111-111111111111";
export const PROJECT_ID = "22222222-2222-4222-8222-222222222222";

export const STATES = {
	empty: `project ${PROJECT_ID} holds no secret`,
	holds: `project ${PROJECT_ID} holds HOBO_CI_VALKEY_URL as secret 33333333-3333-4333-8333-333333333333`,
	updated: `project ${PROJECT_ID} holds HOBO_CI_VALKEY_URL as secret 33333333-3333-4333-8333-333333333333, updated`,
	otherProject: `project 99999999-9999-4999-8999-999999999990 holds HOBO_CI_VALKEY_URL as secret 99999999-9999-4999-8999-999999999999, project ${PROJECT_ID} holds none`,
	ownerMade: `project ${PROJECT_ID} holds HOBO_CI_VALKEY_URL as secret cccccccc-cccc-4ccc-8ccc-cccccccccccc, which the owner made`,
	claimed: `project ${PROJECT_ID} holds HOBO_CD_CLAIM_1 as secret 66666666-6666-4666-8666-666666666666`,
	raced: `project ${PROJECT_ID} holds HOBO_CD_CLAIM_1 twice, as secrets 77777777-7777-4777-8777-777777777777 and 88888888-8888-4888-8888-888888888888`,
	settled: `project ${PROJECT_ID} holds HOBO_CD_CLAIM_1 as secret 77777777-7777-4777-8777-777777777777`,
	repeated: `project ${PROJECT_ID} holds HOBO_CI_VALKEY_URL twice, as secrets aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa and bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`,
} as const;

export function loadBitwardenPact(states: readonly string[]): PactDocument {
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

type SdkCallArguments = Readonly<{
	organizationId?: string;
	id?: string;
	ids?: readonly string[];
	key?: string;
	value?: string;
	note?: string;
	projectIds?: readonly string[];
}>;

export function sdkClient(transport: HttpTransport): BitwardenSdkClient {
	async function send(call: string, body: SdkCallArguments): Promise<string> {
		const response = await transport({
			method: "POST",
			url: `https://sdk.bitwarden.invalid/sdk/secrets.${call}`,
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
			timeoutMs: 5_000,
			maxResponseBytes: 64 * 1024,
		});
		if (response.status === 404) throw new SdkNotFound("secret not found");
		if (response.status !== 200) throw new Error("unexpected status");
		return response.body;
	}
	return {
		secrets: () => ({
			list: async (organizationId) =>
				JSON.parse(await send("list", { organizationId })),
			get: async (id) => JSON.parse(await send("get", { id })),
			create: async (organizationId, key, value, note, projectIds) =>
				JSON.parse(
					await send("create", {
						organizationId,
						key,
						value,
						note,
						projectIds,
					}),
				),
			update: async (organizationId, id, key, value, note, projectIds) =>
				JSON.parse(
					await send("update", {
						organizationId,
						id,
						key,
						value,
						note,
						projectIds,
					}),
				),
			delete: async (ids) => JSON.parse(await send("delete", { ids })),
		}),
	};
}

export type BitwardenReplay = Readonly<{
	world: PactWorld;
	client: BitwardenSdkClient;
}>;

export function bitwardenReplays() {
	const opened: PactWorld[] = [];
	return {
		open(
			states: readonly string[],
			options: Readonly<{
				lifecycle?: PactLifecycle;
				wrap?: (transport: HttpTransport) => HttpTransport;
			}> = {},
		): BitwardenReplay {
			const world = pactBackedTransport(
				loadBitwardenPact(states),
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
