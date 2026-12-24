import { parseManifest } from "@hobo/bindles";
import {
	type DurableEventStore,
	MissingFenceError,
	StaleFenceError,
} from "@hobo/core";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import { expect, it } from "vitest";
import {
	createInProcessCredentialBroker,
	createInProcessExecutor,
	deploy,
	runCompensation,
	runOrchestrator,
	type StreamHeadStore,
} from "../src/index.js";
import type { PlannerRegistry } from "../src/registry/catalog.js";
import { memoryStore } from "./support/memory-store.js";

const SCOPE = {
	tenant: "acme",
	actor: { kind: "user", id: "user:alice" },
} as const;

const registry: PlannerRegistry = {
	catalogHash: "sha256:test",
	providers: () => ["self"],
	definitions: () => [
		{
			port: "kv",
			id: "kv",
			providerId: "self",
			features: [],
			regions: ["eu"],
			specificity: 1,
			priority: 1,
			cost: {
				sku: "local",
				marginalPrice: "0",
				unit: "hour",
				pricingStatus: "verified-zero",
			},
			satisfies: () => ({ kind: "full" }),
		},
	],
};

function remoteFencedStore(): DurableEventStore & StreamHeadStore {
	const { store, log } = memoryStore();
	const epochs = new Map<string, bigint>();
	return {
		...store,
		async append(streamId, events, options) {
			const stored = epochs.get(streamId) ?? 0n;
			const { fenceToken } = options;
			if (stored > 0n && fenceToken === undefined)
				throw new MissingFenceError(streamId, stored);
			if (fenceToken !== undefined && fenceToken < stored)
				throw new StaleFenceError(streamId, fenceToken, stored);
			const result = await store.append(streamId, events, options);
			if (fenceToken !== undefined) epochs.set(streamId, fenceToken);
			return result;
		},
		async loadStreamHead(streamId) {
			const events = log.filter((event) => event.streamId === streamId);
			if (events.length === 0) return undefined;
			return {
				streamId,
				revision: events.length,
				ownerEpoch: epochs.get(streamId) ?? 0n,
			};
		},
	};
}

it("runs and tears down a fenced deployment on a store that answers heads asynchronously", async () => {
	const store = remoteFencedStore();
	const actorHost = createInMemoryActorHost();
	const existing = new Set<string>();
	const orchestrator = {
		store,
		actorHost,
		broker: createInProcessCredentialBroker(),
		executor: createInProcessExecutor({
			iac: {
				id: "local",
				preview: async () => ({ summary: "one change", changes: 1 }),
				apply: async ({ resourceId }) => {
					existing.add(resourceId);
					return {};
				},
				destroy: async ({ resourceId }) => {
					existing.delete(resourceId);
				},
				refresh: async () => ({ drift: false, observed: {} }),
			},
		}),
	};
	const planned = await deploy(
		{ store, actorHost, registry },
		{
			deploymentId: "web",
			bindle: parseManifest({
				schema: "hobo.manifest/v1",
				componentHost: { kind: "wasmtime", version: "1.0.0" },
				resources: { sessions: { type: "data.v1", port: "kv" } },
			}),
		},
		SCOPE,
	);
	if (planned.status !== "planned") throw new Error(planned.reason);
	const head = await store.loadStreamHead?.("deployment:web");
	expect(head?.ownerEpoch).toBeGreaterThan(0n);

	const run = () => runOrchestrator(orchestrator, planned.plan, "web", SCOPE);
	expect((await run()).status).toBe("deployed");
	expect([...existing]).toEqual(["sessions"]);
	const down = await runCompensation(
		orchestrator,
		planned.plan,
		"web",
		{ resourceId: "sessions", reason: "operator-requested teardown" },
		SCOPE,
	);
	expect(down.status).toBe("rolled-back");
	expect(existing.size).toBe(0);
	expect((await run()).status).toBe("deployed");
});
