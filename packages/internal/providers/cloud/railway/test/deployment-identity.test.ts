import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type {
	DurableCommitRequest,
	DurableEventStore,
	EventEnvelope,
	ResolveRequest,
} from "@hobo/core";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { pactBackedTransport } from "@hobo/testing-core";
import { expect, it } from "vitest";
import {
	RAILWAY_SERVICE_PRODUCT_ID,
	railwayResolverRegistry,
} from "../src/index.js";

const PACT_PATH = fileURLToPath(
	new URL("../contracts/provider-railway-hosting.pact.json", import.meta.url),
);
const PACT = parsePactDocument(
	JSON.parse(readFileSync(PACT_PATH, "utf8")),
	PACT_PATH,
);
const actor = { kind: "service", id: "railway-test" } as const;
const request: ResolveRequest = {
	ref: {
		slot: "service",
		productId: RAILWAY_SERVICE_PRODUCT_ID,
		logicalId: "app",
	},
	desired: {
		projectId: "project-one",
		environmentId: "environment-one",
		serviceId: "service-one",
		commitSha: "a".repeat(40),
		operationId: "operation-one",
	},
	credentialRef: "vault://railway/project",
};

function refused(): never {
	throw new Error("unexpected store call");
}

it("records the located deployment and refuses altered history", async () => {
	const history: EventEnvelope[] = [];
	const store: DurableEventStore = {
		append: refused,
		subscribe: refused,
		snapshot: refused,
		readAll: refused,
		async *read() {
			yield* history;
		},
		async commit({ streamId, append, events }: DurableCommitRequest) {
			const appended = events.map((event, index) => ({
				id: `event-${index + 1}`,
				streamId,
				seq: append.expectedSeq + index + 1,
				ts: "2026-08-25T00:00:00.000Z",
				tenant: append.tenant,
				actor: append.actor,
				type: event.type,
				v: event.v ?? 1,
				data: event.data,
				meta: {},
			}));
			history.push(...appended);
			return {
				append: { streamId, appended, deduped: [] },
				effects: [],
			};
		},
	};
	const world = pactBackedTransport(PACT);
	const resolver = railwayResolverRegistry({
		projectId: "project-one",
		environmentId: "environment-one",
		resolveCredential: async () => "private-test-project-token",
		mutationJournal: {
			persistence: "durable-cas",
			claim: async () => ({ status: "claimed" }),
			acknowledge: async () => {},
			uncertain: async () => {},
		},
		deploymentStore: {
			store,
			tenantId: "tenant",
			actor,
			fenceToken: 1n,
			nowMs: () => 1000,
		},
	}).get(RAILWAY_SERVICE_PRODUCT_ID);
	if (!resolver) throw new Error("missing Railway resolver");

	const created = await resolver.reconcile(request, world.transport);
	const [located] = history;
	if (!located) throw new Error("no deployment was recorded");
	expect(located.data).toMatchObject({ deploymentId: created.physicalId });
	for (const altered of [
		[{ ...located, type: "railway.DeploymentRetired" }],
		[{ ...located, tenant: "other" }],
		[located, { ...located, seq: 2 }],
	]) {
		history.splice(0, history.length, ...altered);
		await expect(resolver.read(request, world.transport)).rejects.toThrow(
			"foreign or not immutable",
		);
	}
});
