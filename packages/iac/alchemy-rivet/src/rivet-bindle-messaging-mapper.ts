/* oxlint-disable anti-slop/no-runtime-typeof -- Mapper options cross the provider boundary. */
import { types } from "node:util";
import type { Providers } from "@alchemy.run/rivet";
import {
	AlchemyIacError,
	type AlchemyPrimitiveGraph,
	type AlchemyPrimitiveInput,
	type AlchemyPrimitiveMapper,
	type PrimitiveDeclaration,
} from "@hobo/iac-alchemy";
import { bindRivetHttpSource } from "@hobo/iac-alchemy/rivet";
import {
	inspectRivetRegistry,
	isRivetSynchronousTrue,
} from "@hobo/iac-alchemy/rivet/composition";
import {
	createRivetMultiPoolPrimitiveMappers,
	type RivetPoolSource,
} from "@hobo/iac-alchemy/rivet/multi";
import type { RivetHttpEntrypoint } from "@hobo/iac-alchemy/rivet/runtime";
import * as Effect from "effect/Effect";
import {
	inspectRivetBindleMessagingApplication,
	type RivetBindleMessagingApplication,
} from "./rivet-bindle-messaging.js";

export interface RivetBindleMessagingMapperOptions
	extends RivetPoolSource<RivetHttpEntrypoint> {
	readonly application: RivetBindleMessagingApplication;
	readonly verifyPool: (
		claim: RivetPoolSource<RivetHttpEntrypoint> & {
			readonly application: RivetBindleMessagingApplication;
		},
	) => boolean;
}
function invalid(): never {
	throw new AlchemyIacError(
		"BINDLE_GRAPH_UNSUPPORTED",
		"the messaging graph does not match the verified application and pool",
	);
}
function same(left: readonly string[], right: readonly string[]): boolean {
	return (
		left.length === right.length &&
		[...left].sort().every((item, index) => item === [...right].sort()[index])
	);
}
export function createRivetBindleMessagingMappers<Requirements>(
	options: RivetBindleMessagingMapperOptions,
): Readonly<
	Record<
		"api" | "web" | "service" | "ui" | "topic" | "queue",
		AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers>
	>
> {
	type BuildInput = Parameters<
		AlchemyPrimitiveMapper<
			RivetHttpEntrypoint,
			Requirements,
			Providers
		>["build"]
	>[0];
	if (typeof options !== "object" || options === null || types.isProxy(options))
		return invalid();
	const fields = [
		"source",
		"poolDigest",
		"isolationDigest",
		"poolHost",
		"application",
		"verifyPool",
	];
	if (
		Reflect.ownKeys(options).length !== fields.length ||
		fields.some((key) => {
			const field = Object.getOwnPropertyDescriptor(options, key);
			return field?.enumerable !== true || !Object.hasOwn(field, "value");
		})
	)
		return invalid();
	const { application, verifyPool, poolDigest, isolationDigest, poolHost } =
		options;
	const captured = inspectRivetBindleMessagingApplication(application);
	if (
		!captured ||
		typeof verifyPool !== "function" ||
		types.isProxy(verifyPool)
	)
		return invalid();
	const source = bindRivetHttpSource(options.source);
	const pool = Object.freeze({ source, poolDigest, isolationDigest, poolHost });
	const names = [
		...captured.topics.map((entry) => entry.resourceName),
		...captured.queues.map((entry) => entry.resourceName),
	].sort();
	const owner = names[0];
	if (
		!owner ||
		captured.topics.length === 0 ||
		captured.queues.length === 0 ||
		new Set(names).size !== names.length ||
		source.resourceName !== captured.applicationName
	)
		return invalid();
	const matches = () => {
		try {
			const registry = inspectRivetRegistry(source.registry);
			const app = application.application;
			return (
				inspectRivetBindleMessagingApplication(application) === captured &&
				source.binding === app.http &&
				source.actorName === app.http.actorName &&
				source.sourceFence.environmentDigest === app.bus.semanticDigest &&
				registry?.names.length === 2 + captured.queues.length &&
				registry.actor(app.http.actorName) === app.http.actor &&
				registry.actor(app.bus.actorName) === app.bus.actor &&
				captured.queues.every(
					({ queue }) => registry.actor(queue.actorName) === queue.actor,
				)
			);
		} catch {
			return false;
		}
	};
	const base = createRivetMultiPoolPrimitiveMappers<
		RivetHttpEntrypoint,
		Requirements
	>([pool], (entry) => {
		if (
			!matches() ||
			entry.source.binding !== application.application.http ||
			entry.source.registry !== source.registry
		)
			return false;
		try {
			return (
				isRivetSynchronousTrue(
					verifyPool(Object.freeze({ ...entry, application })),
				) && matches()
			);
		} catch {
			return false;
		}
	});
	const expectedGrant = (name: string) => {
		const topic = captured.topics.find((entry) => entry.resourceName === name);
		if (topic)
			return {
				kind: "topic",
				allow: [
					...(topic.grant.publish ? ["publish"] : []),
					...(topic.grant.subscriptions.length ? ["subscribe"] : []),
				],
			};
		const queue = captured.queues.find((entry) => entry.resourceName === name);
		return queue ? { kind: "queue", allow: queue.queue.allow } : undefined;
	};
	const validDependency = (declaration: PrimitiveDeclaration) => {
		const expected = expectedGrant(declaration.name);
		return (
			expected !== undefined &&
			declaration.kind === expected.kind &&
			declaration.stableId === `${expected.kind}:${declaration.name}` &&
			declaration.dependsOn.length === 0 &&
			declaration.annotations.length === 0 &&
			same(declaration.declaredAllow, expected.allow)
		);
	};
	const validateGraph = (graph: AlchemyPrimitiveGraph<Requirements>) => {
		const app = graph.nodes[captured.applicationName];
		if (
			!matches() ||
			graph.bindleName !== captured.bindleName ||
			!app ||
			app.declaration.kind !== source.kind ||
			!same(app.dependencies, names)
		)
			return invalid();
		for (const name of names) {
			const node = graph.nodes[name];
			if (
				!node ||
				node.dependencies.length ||
				!validDependency(node.declaration)
			)
				return invalid();
		}
		for (const [name, row] of Object.entries(graph.nodes)) {
			if (
				((row.declaration.kind === "topic" ||
					row.declaration.kind === "queue") &&
					!names.includes(name)) ||
				(name !== captured.applicationName &&
					row.dependencies.some((dependency) => names.includes(dependency)))
			)
				return invalid();
		}
	};
	const withoutDependencies = (
		input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
	) => {
		if (
			input.entrypoint !== application.application.http.entrypoint ||
			input.bindleName !== captured.bindleName ||
			!matches()
		)
			return invalid();
		return {
			...input,
			declaration: { ...input.declaration, dependsOn: [] },
			dependencyDeclarations: Object.freeze({}),
		};
	};
	const appMapper = (
		kind: "api" | "web" | "service" | "ui",
	): AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers> =>
		Object.freeze({
			resourceTypes: base[kind].resourceTypes,
			operations: base[kind].operations,
			annotations: base[kind].annotations,
			bindsEntrypoint: true,
			validateGraph,
			limitations: Object.freeze([
				"Only the captured application and its named topic and queue dependencies share this verified pool.",
			]),
			validate: (
				input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
			) => {
				base[kind].validate(withoutDependencies(input));
			},
			build: (input: BuildInput) => {
				base[kind].validate(withoutDependencies(input));
				const primary = input.dependencies[owner];
				if (!primary || !same(Object.keys(input.dependencies), names))
					return invalid();
				return Effect.succeed({
					primary,
					resources: [],
					sharedDependency: owner,
					boundDependencies: names,
					boundEntrypoint: application.application.http.entrypoint,
				});
			},
		});
	const dependencyMapper = (
		kind: "topic" | "queue",
	): AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers> =>
		Object.freeze({
			resourceTypes: Object.freeze(["Rivet.DurableObject"]),
			operations: Object.freeze(
				kind === "topic"
					? ["publish", "subscribe"].filter((op) =>
							captured.topics.some(({ grant }) =>
								op === "publish"
									? grant.publish
									: grant.subscriptions.length > 0,
							),
						)
					: ["enqueue", "dequeue"].filter((op) =>
							captured.queues.some(({ queue }) =>
								queue.allow.includes(op as "enqueue" | "dequeue"),
							),
						),
			),
			annotations: Object.freeze([]),
			bindsEntrypoint: false,
			validateGraph,
			limitations: Object.freeze([
				"The resource shares the verified application pool and its bounded messaging runtime.",
				"Reported operations are the union of the captured resources; each resource is limited to its declared grants.",
			]),
			validate: (
				input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
			) => {
				if (
					!matches() ||
					input.bindleName !== captured.bindleName ||
					input.declaration.kind !== kind ||
					!validDependency(input.declaration) ||
					input.entrypoint !== undefined ||
					Object.keys(input.dependencyDeclarations).length
				)
					return invalid();
			},
			build: (input: BuildInput) => {
				if (
					!matches() ||
					input.bindleName !== captured.bindleName ||
					input.declaration.kind !== kind ||
					!validDependency(input.declaration) ||
					input.entrypoint !== undefined ||
					Object.keys(input.dependencies).length
				)
					return invalid();
				if (input.declaration.name !== owner) {
					const primary = input.priorPrimitives?.[owner];
					if (!primary) return invalid();
					return Effect.succeed({
						primary,
						resources: [],
						sharedPrimitive: owner,
						boundDependencies: [],
					});
				}
				const declaration: PrimitiveDeclaration = {
					kind: source.kind,
					name: captured.applicationName,
					stableId: `${source.kind}:${captured.applicationName}`,
					declaredAllow: [],
					dependsOn: [],
					annotations: [],
				};
				return base[source.kind]
					.build({
						bindleName: input.bindleName,
						requirements: input.requirements,
						declaration,
						entrypoint: application.application.http.entrypoint,
						dependencyDeclarations: {},
						dependencies: {},
					})
					.pipe(
						Effect.map((mapped) => ({
							primary: mapped.primary,
							resources: mapped.resources,
							boundDependencies: [],
						})),
					);
			},
		});
	return Object.freeze({
		api: appMapper("api"),
		web: appMapper("web"),
		service: appMapper("service"),
		ui: appMapper("ui"),
		topic: dependencyMapper("topic"),
		queue: dependencyMapper("queue"),
	});
}
/* oxlint-enable anti-slop/no-runtime-typeof */
