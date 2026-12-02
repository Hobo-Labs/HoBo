import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import { DURABLE_QUEUE_MAX_LIMITS, type DurableQueue } from "@hobo/core";
import {
	alchemyTarget,
	createAlchemyIacProvider,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { createDurableQueueWitHost } from "@hobo/runtime/durable-queue-host";
import { createRivetDurableQueueActor } from "@hobo/runtime-rivet";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { setup } from "rivetkit";
import { expect, test } from "vitest";
import { bindle } from "../../../bindles/core/src/bindle.js";
import { sessionReplay } from "../../../bindles/core/src/session-replay.js";
import { createRivetHttpWitQueueApplication } from "../src/rivet-http-wit-queue.js";
import { createRivetHttpWitQueueMappers } from "../src/rivet-http-wit-queue-mapper.js";
import { testStateOwnership } from "./route-fixture.js";

const digest = (value: string) => `sha256:${value.repeat(64)}`;
function fixture() {
	let valid = true;
	const queue = createRivetDurableQueueActor({
		actorName: "jobs",
		queueKey: "jobs",
		semanticDigest: digest("d"),
		allow: ["enqueue"],
		limits: DURABLE_QUEUE_MAX_LIMITS,
		now: () => 1000,
		maxInFlight: 2,
		timeoutMs: 1000,
		authorize: () => true,
	});
	const port: DurableQueue = {
		limits: async () => ({ status: "available", value: queue.limits }),
		enqueue: async (input) => ({
			status: "committed",
			value: { messageId: "m1", idempotencyKey: input.message.idempotencyKey },
		}),
		dequeue: async () => ({ status: "committed", value: [] }),
		complete: async () => ({ status: "rejected", code: "lease-lost" }),
		release: async () => ({ status: "rejected", code: "lease-lost" }),
		extendLease: async () => ({ status: "rejected", code: "lease-lost" }),
	};
	const transport = createDurableQueueWitHost(port, {
		limits: queue.limits,
		now: () => 1000,
		maxInFlight: 2,
		timeoutMs: 1000,
		authorize: () => true,
	});
	const application = createRivetHttpWitQueueApplication({
		actorName: "web",
		queue,
		transport,
		verifyScope: () => valid,
		authorizeHttp: () => true,
		authorizeQueue: () => true,
		now: () => 1000,
		maxInFlight: 2,
		timeoutMs: 1000,
		application: () => async () => new Response("ok"),
	});
	const registry = setup({
		use: { web: application.http.actor, jobs: queue.actor },
		noWelcome: true,
	});
	const calls: string[] = [];
	const options = {
		bindleName: "queue-app",
		application,
		source: {
			main: "/src/app-main.ts",
			resourceName: "web",
			kind: "web" as const,
			actorName: "web",
			sourceDigest: digest("a"),
			sourceFence: {
				sourceDigest: digest("a"),
				environmentDigest: queue.semanticDigest,
				proofRef: "host:source",
				verify: () => valid,
			},
			registry,
			binding: application.http,
			verifySource: () => valid,
		},
		poolDigest: digest("b"),
		isolationDigest: digest("c"),
		poolHost: {
			deployExternal: ({ main }: { main: string }) =>
				Effect.sync(() => {
					calls.push(main);
				}),
			deployCrate: () => Effect.void,
		},
		verifyPool: () => valid,
	};
	const definition = bindle("queue-app", (b) => {
		const jobs = b.queue().allow("enqueue");
		return {
			jobs,
			web: b
				.web(application.http.entrypoint)
				.with(sessionReplay({ enabled: false }))
				.dependsOn(jobs),
		};
	});
	return {
		application,
		queue,
		registry,
		calls,
		options,
		definition,
		revoke: () => {
			valid = false;
		},
	};
}

test("the queue and web application share one Alchemy DurableObject", async () => {
	const f = fixture();
	const mappers = createRivetHttpWitQueueMappers(f.options);
	const providers = Layer.effect(
		Providers,
		Provider.collection([DurableObjectResource]),
	).pipe(
		Layer.provide(
			Provider.succeed(DurableObjectResource, {
				reconcile: () =>
					Effect.succeed({
						name: "web",
						pool: "pool",
						endpoint: "https://rivet.test",
						namespace: "test",
						token: undefined,
					}),
				delete: () => Effect.void,
			}),
		),
	);
	const stack = Stack(
		"QueueApp",
		{ providers, state: inMemoryState() },
		mapBindleToAlchemy(f.definition, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}).pipe(Effect.map(() => ({}))),
	);
	const directory = mkdtempSync(join(tmpdir(), "hobo-rivet-queue-app-"));
	const previous = process.env.ALCHEMY_HOME;
	process.env.ALCHEMY_HOME = join(directory, "auth");
	try {
		const provider = createAlchemyIacProvider({
			stateOwnership: testStateOwnership,
			stack,
			runtimeLayer: Alchemist.layer(),
			runtimeDirectory: directory,
			composite: {
				proofRef: "host:source",
				environmentDigest: f.queue.semanticDigest,
				sourceRequirements: [
					{
						resourceId: "web",
						resourceType: "Rivet.DurableObject",
						bindleName: "queue-app",
						applicationName: "web",
						sourceKind: "rivet-http",
						sourcePath: f.options.source.main,
					},
				],
				verifyEnvironment: () => true,
				verifyPlan: ({ sourceClaims }) =>
					sourceClaims.length === 1 &&
					sourceClaims[0]?.sourcePath === f.options.source.main,
			},
			target: alchemyTarget({
				targetId: "yard",
				tenantId: "tenant",
				stackName: "QueueApp",
				stage: "test",
				programResourceId: "app",
				sourceDigest: digest("a"),
				inventoryEvidenceRef: "inventory:1",
				resources: [
					{
						resourceId: "web",
						resourceType: "Rivet.DurableObject",
						providerId: "rivet",
						providerAccountRef: "account",
						productId: "actor",
					},
				],
			}),
			financial: {
				assess: (inventory) => ({ inventory }),
				admit: async () => {
					throw new Error("unexpected admission");
				},
				revalidate: () => true,
				uncertain: () => {},
			},
		});
		const result = await provider.preview({
			programId: "app",
			deploymentId: "d",
			resourceId: "app",
			provider: "rivet",
			driver: "external",
			action: "apply",
			stackName: "QueueApp",
		});
		expect(result.changes).toBe(1);
		expect(f.calls).toEqual([f.options.source.main]);
	} finally {
		if (previous === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = previous;
		rmSync(directory, { recursive: true, force: true });
	}
});

test("the mapper rejects changed grants, graph, registry and revoked scope", () => {
	const f = fixture();
	const mappers = createRivetHttpWitQueueMappers(f.options);
	const wrong = bindle("queue-app", (b) => {
		const jobs = b.queue().allow("enqueue", "dequeue");
		return {
			jobs,
			web: b
				.web(f.application.http.entrypoint)
				.with(sessionReplay({ enabled: false }))
				.dependsOn(jobs),
		};
	});
	expect(() =>
		mapBindleToAlchemy(wrong, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
	const noEdge = bindle("queue-app", (b) => ({
		jobs: b.queue().allow("enqueue"),
		web: b
			.web(f.application.http.entrypoint)
			.with(sessionReplay({ enabled: false })),
	}));
	expect(() =>
		mapBindleToAlchemy(noEdge, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
	const other = setup({
		use: {
			web: f.application.http.actor,
			jobs: f.queue.actor,
			extra: f.queue.actor,
		},
		noWelcome: true,
	});
	expect(() =>
		createRivetHttpWitQueueMappers({
			...f.options,
			source: { ...f.options.source, registry: other },
		}),
	).toThrow();
	f.revoke();
	expect(() =>
		mapBindleToAlchemy(f.definition, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}),
	).toThrow();
});

test("direct mapper calls cannot bypass queue and application dependency validation", () => {
	const f = fixture();
	const mappers = createRivetHttpWitQueueMappers(f.options);
	const queue = {
		bindleName: "queue-app",
		declaration: {
			kind: "queue",
			name: "jobs",
			stableId: "queue:jobs",
			declaredAllow: ["enqueue"],
			dependsOn: [],
			annotations: [],
		},
		requirements: {},
		entrypoint: undefined,
		dependencyDeclarations: {},
	};
	expect(() =>
		mappers.queue?.validate?.({
			...queue,
			declaration: {
				...queue.declaration,
				declaredAllow: ["enqueue", "enqueue"],
			},
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
	expect(() =>
		mappers.queue?.build({
			...queue,
			dependencies: { unexpected: Object.create(null) },
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
	const web = f.definition.resources.web;
	if (!web) throw new Error("missing web declaration");
	expect(() =>
		mappers.web?.validate?.({
			bindleName: "queue-app",
			declaration: web,
			entrypoint: f.application.http.entrypoint,
			requirements: {},
			dependencyDeclarations: {},
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
});
