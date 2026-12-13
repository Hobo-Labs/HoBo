import { DurableObjectResource, Pool, Providers } from "@alchemy.run/rivet";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import { existingExternalConnection } from "@hobo/iac-alchemy/existing-connection";
import { inMemoryState } from "alchemy";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import type { Stack } from "alchemy/Stack";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { setup } from "rivetkit";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { createRivetBindleMessagingApplication } from "../src/rivet-bindle-messaging.js";
import {
	createRivetExternalPoolMappers,
	rivetExternalEnvironmentKey,
	verifyRivetExternalEnvironment,
} from "../src/rivet-external-pool-mapper.js";

it("binds the verified external resource through an inventoried native Rivet pool", async () => {
	const definition = bindle("shop", (b) => {
		const catalog = b.external({
			endpoints: { api: "https://catalog.example/v1" },
		});
		return {
			catalog,
			web: b
				.web()
				.with(sessionReplay({ enabled: false }))
				.dependsOn(catalog),
		};
	});
	const app = createRivetBindleMessagingApplication({
		mode: "topicless",
		actorName: "web",
		environmentDigest: `sha256:${"a".repeat(64)}`,
		verifyScope: () => true,
		authorize: () => true,
		bindle: {
			bindleName: definition.name,
			applicationName: "web",
			resources: definition.resources,
			edges: definition.edges,
			bindings: [],
		},
		queues: [],
		now: () => 1000,
		verifyQueue: () => true,
		verifyExternal: () => true,
		application: () => async () => new Response("ok"),
	});
	const registry = setup({
		use: { web: app.application.http.actor },
		noWelcome: true,
	});
	const sourceDigest = `sha256:${"b".repeat(64)}`;
	const createPoolHost = Effect.gen(function* () {
		const context = yield* Effect.context<Providers | Stack>();
		return {
			deployExternal: ({ id, main }: { id: string; main: string }) =>
				Effect.gen(function* () {
					const pool = yield* Pool("Nodes", {
						endpoint: "https://rivet.test",
						token: Redacted.make("token"),
						namespace: "shop",
					});
					yield* pool.bind(id, {
						durableObjects: [
							{ name: id, module: main, handler: "", external: true },
						],
					});
				}).pipe(Effect.provide(context)),
			deployCrate: () => Effect.void,
		};
	});
	const options = {
		application: app,
		source: {
			main: "/src/main.ts",
			resourceName: "web",
			kind: "web" as const,
			actorName: "web",
			sourceDigest,
			sourceFence: {
				sourceDigest,
				environmentDigest: `sha256:${"a".repeat(64)}`,
				proofRef: "host:source",
				verify: () => true,
			},
			registry,
			binding: app.application.http,
			verifySource: () => true,
		},
		resourceTypes: ["Rivet.DurableObject", "Rivet.Pool"],
		createPoolHost,
		verifyPool: () => true,
	};
	let reads = 0;
	for (const key of Object.keys(options)) {
		const changed = { ...options };
		Object.defineProperty(changed, key, {
			enumerable: true,
			get() {
				reads++;
				return undefined;
			},
		});
		expect(() => createRivetExternalPoolMappers(changed)).toThrow(
			"BINDLE_GRAPH_UNSUPPORTED",
		);
	}
	const types = [...options.resourceTypes];
	Object.defineProperty(types, 1, {
		enumerable: true,
		get() {
			reads++;
			return "Rivet.Pool";
		},
	});
	for (const resourceTypes of [
		types,
		[...options.resourceTypes, "Rivet.Pool"],
		[...options.resourceTypes, " "],
		[
			...options.resourceTypes,
			...Array.from({ length: 31 }, (_, i) => String(i)),
		],
	]) {
		expect(() =>
			createRivetExternalPoolMappers({ ...options, resourceTypes }),
		).toThrow("BINDLE_GRAPH_UNSUPPORTED");
	}
	expect(reads).toBe(0);
	const mappers = createRivetExternalPoolMappers(options);
	const connection = existingExternalConnection("Partner.Catalog", {
		check: Effect.void,
		timeoutMs: 1000,
		verify: () => true,
	});
	const deployed = {
		...definition,
		entrypoint: (name: string) =>
			name === "web" ? app.application.http.entrypoint : undefined,
	};
	const stack = {
		name: "Shop",
		stage: "test",
		resources: {},
		bindings: {},
		actions: {},
	};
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
						namespace: "shop",
						token: undefined,
					}),
				delete: () => Effect.void,
			}),
		),
	);
	const mapped = await Effect.runPromise(
		mapBindleToAlchemy(
			deployed,
			{ ...mappers, external: connection.mapping },
			{ assessRequirements: () => ({ status: "supported" }) },
		).pipe(
			Effect.provideService(StackContext, stack),
			Effect.provide(Layer.merge(providers, connection.providers())),
		),
	);
	expect(mapped.resources.map((resource) => resource.Type).sort()).toEqual([
		"Partner.Catalog",
		"Rivet.DurableObject",
		"Rivet.Pool",
	]);
	const claim = app.externals.claims[0];
	if (!claim) throw new Error("external claim missing");
	const key = rivetExternalEnvironmentKey(claim);
	expect(
		verifyRivetExternalEnvironment(claim, {
			[key]: JSON.stringify([true, claim.endpoints]),
		}),
	).toBe(true);
	expect(
		verifyRivetExternalEnvironment(claim, {
			[key]: JSON.stringify([false, claim.endpoints]),
		}),
	).toBe(false);
	expect(Object.keys(stack.bindings)).toContain("Nodes");
	expect(Object.keys(Output.upstreamAny(stack.bindings))).toContain("catalog");
	const poolBindings = Object.getOwnPropertyDescriptor(
		stack.bindings,
		"Nodes",
	)?.value;
	const externalBinding = poolBindings?.find(
		(binding: { sid: string }) => binding.sid === "hobo-external-dependencies",
	);
	const environmentValue = externalBinding?.data?.env?.[key];
	expect(Output.isOutput(environmentValue)).toBe(true);
	expect(Object.keys(Output.upstreamAny(environmentValue))).toEqual([
		"catalog",
	]);
	const resolved = await Effect.runPromise(
		Output.evaluate(environmentValue, { catalog: { reachable: true } }).pipe(
			Effect.provide(inMemoryState()),
		),
	);
	expect(verifyRivetExternalEnvironment(claim, { [key]: resolved })).toBe(true);
	const unavailable = await Effect.runPromise(
		Output.evaluate(environmentValue, { catalog: { reachable: false } }).pipe(
			Effect.provide(inMemoryState()),
		),
	);
	expect(verifyRivetExternalEnvironment(claim, { [key]: unavailable })).toBe(
		false,
	);
	const changed = bindle("shop", (b) => {
		const catalog = b.external({
			endpoints: { api: "https://other.example/v1" },
		});
		return {
			catalog,
			web: b
				.web()
				.with(sessionReplay({ enabled: false }))
				.dependsOn(catalog),
		};
	});
	const webMapper = mappers.web;
	const webDeclaration = changed.resources.web;
	const catalogDeclaration = changed.resources.catalog;
	if (!webMapper || !webDeclaration || !catalogDeclaration)
		throw new Error("mapping missing");
	expect(() =>
		webMapper.validate?.({
			bindleName: "shop",
			declaration: webDeclaration,
			entrypoint: app.application.http.entrypoint,
			requirements: changed.requirements,
			dependencyDeclarations: { catalog: catalogDeclaration },
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
	const withoutPool = createRivetExternalPoolMappers({
		...options,
		createPoolHost: Effect.succeed({
			deployExternal: () => Effect.void,
			deployCrate: () => Effect.void,
		}),
	});
	await expect(
		Effect.runPromise(
			mapBindleToAlchemy(
				deployed,
				{ ...withoutPool, external: connection.mapping },
				{ assessRequirements: () => ({ status: "supported" }) },
			).pipe(
				Effect.provideService(StackContext, {
					name: "Shop",
					stage: "test",
					resources: {},
					bindings: {},
					actions: {},
				}),
				Effect.provide(Layer.merge(providers, connection.providers())),
			),
		),
	).rejects.toThrow("BINDLE_GRAPH_UNSUPPORTED");
});
