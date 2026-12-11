/* oxlint-disable anti-slop/no-runtime-typeof */
import { types } from "node:util";
import type { Providers } from "@alchemy.run/rivet";
import { AlchemyIacError } from "@hobo/iac-alchemy/errors";
import {
	type AlchemyPrimitiveGraph,
	type AlchemyPrimitiveInput,
	type AlchemyPrimitiveMapper,
	type PrimitiveDeclaration,
} from "@hobo/iac-alchemy/bindle-contract";
import * as Effect from "effect/Effect";
import { bindRivetHttpSource } from "./rivet.js";
import { everyBounded, includesBounded } from "./rivet-bounded-array.js";
import {
	inspectRivetRegistry,
	isRivetSynchronousTrue,
} from "./rivet-composition-support.js";
import {
	isRivetHttpSchedulerApplication,
	type RivetHttpSchedulerApplication,
	type RivetSchedulerHttpEntrypoint,
} from "./rivet-http-scheduler.js";
import {
	createRivetMultiPoolPrimitiveMappers,
	type RivetPoolSource,
} from "./rivet-multi.js";
import type { RivetHttpEntrypoint } from "./rivet-runtime.js";

type SchedulerMapperBuildInput<Requirements> = Parameters<
	AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers>["build"]
>[0];

export interface RivetHttpSchedulerMapperOptions
	extends RivetPoolSource<RivetSchedulerHttpEntrypoint> {
	readonly bindleName: string;
	readonly application: RivetHttpSchedulerApplication;
	readonly verifyPool: (
		claim: RivetPoolSource<RivetSchedulerHttpEntrypoint> & {
			readonly application: RivetHttpSchedulerApplication;
		},
	) => boolean;
}

export function createRivetHttpSchedulerMappers<Requirements>(
	options: RivetHttpSchedulerMapperOptions,
): Readonly<
	Record<
		"api" | "web" | "service" | "ui" | "schedule",
		AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers>
	>
> {
	const names = [
		"application",
		"bindleName",
		"source",
		"poolDigest",
		"isolationDigest",
		"poolHost",
		"verifyPool",
	];
	if (
		typeof options !== "object" ||
		options === null ||
		types.isProxy(options) ||
		(Object.getPrototypeOf(options) !== Object.prototype &&
			Object.getPrototypeOf(options) !== null) ||
		Reflect.ownKeys(options).length !== names.length
	)
		throw new AlchemyIacError(
			"RIVET_POOL_UNVERIFIED",
			"pool options must be own data",
		);
	for (const name of names) {
		const field = Object.getOwnPropertyDescriptor(options, name);
		if (field?.enumerable !== true || !Object.hasOwn(field, "value"))
			throw new AlchemyIacError(
				"RIVET_POOL_UNVERIFIED",
				"pool options must be own data",
			);
	}
	const {
		application,
		bindleName,
		poolDigest,
		isolationDigest,
		poolHost,
		verifyPool,
	} = options;
	if (
		!isRivetHttpSchedulerApplication(application) ||
		typeof bindleName !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(bindleName) ||
		typeof verifyPool !== "function" ||
		types.isProxy(verifyPool)
	)
		throw new AlchemyIacError(
			"RIVET_POOL_UNVERIFIED",
			"a verified schedule application and pool are required",
		);
	const source = bindRivetHttpSource(options.source);
	const pool = Object.freeze({ source, poolDigest, isolationDigest, poolHost });
	const matches = () => {
		try {
			const registry = inspectRivetRegistry(source.registry);
			return (
				isRivetHttpSchedulerApplication(application) &&
				source.binding === application.http &&
				source.resourceName === application.http.actorName &&
				source.sourceFence.environmentDigest ===
					application.scheduler.semanticDigest &&
				registry?.names.length === 2 &&
				registry.actor(application.http.actorName) === application.http.actor &&
				registry.actor(application.scheduler.actorName) ===
					application.scheduler.actor
			);
		} catch {
			return false;
		}
	};
	const base = createRivetMultiPoolPrimitiveMappers<
		RivetSchedulerHttpEntrypoint,
		Requirements
	>([pool], (entry) => {
		if (
			!matches() ||
			entry.source.binding !== application.http ||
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
	const applicationName = source.resourceName;
	const scheduleName = application.scheduler.actorName;
	const boundedNames = (value: readonly string[]) => {
		if (
			!Array.isArray(value) ||
			types.isProxy(value) ||
			Object.getPrototypeOf(value) !== Array.prototype ||
			value.length > 256 ||
			Reflect.ownKeys(value).length !== value.length + 1
		)
			return false;
		for (let index = 0; index < value.length; index++) {
			const field = Object.getOwnPropertyDescriptor(value, String(index));
			if (
				field?.enumerable !== true ||
				!Object.hasOwn(field, "value") ||
				typeof field.value !== "string"
			)
				return false;
		}
		return true;
	};
	const namesEqual = (left: readonly string[], right: readonly string[]) =>
		boundedNames(left) &&
		boundedNames(right) &&
		left.length === right.length &&
		everyBounded(left, (item) => includesBounded(right, item)) &&
		everyBounded(right, (item) => includesBounded(left, item));
	const validateGraph = (graph: AlchemyPrimitiveGraph<Requirements>) => {
		const app = graph.nodes[applicationName];
		const schedule = graph.nodes[scheduleName];
		if (
			!matches() ||
			graph.bindleName !== bindleName ||
			app === undefined ||
			app.declaration.kind !== source.kind ||
			!namesEqual(app.dependencies, [scheduleName]) ||
			schedule === undefined ||
			schedule.declaration.kind !== "schedule" ||
			schedule.dependencies.length !== 0 ||
			schedule.declaration.annotations.length !== 0 ||
			!namesEqual(schedule.declaration.declaredAllow, [])
		)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				"the schedule and application graph does not match the verified runtime",
			);
		for (const [name, row] of Object.entries(graph.nodes))
			if (
				(row.declaration.kind === "schedule" && name !== scheduleName) ||
				(name !== applicationName &&
					includesBounded(row.dependencies, scheduleName))
			)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"the schedule is bound to another resource",
				);
	};
	const validSchedule = (declaration: PrimitiveDeclaration) =>
		declaration.kind === "schedule" &&
		declaration.name === scheduleName &&
		declaration.stableId === `schedule:${scheduleName}` &&
		declaration.dependsOn.length === 0 &&
		declaration.annotations.length === 0 &&
		namesEqual(declaration.declaredAllow, []);
	const validateSchedule = (
		input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
	) => {
		if (
			!matches() ||
			input.bindleName !== bindleName ||
			!validSchedule(input.declaration) ||
			input.entrypoint !== undefined ||
			Object.keys(input.dependencyDeclarations).length !== 0
		)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				"the schedule does not match the verified runtime",
			);
	};
	const withoutDependencies = (
		input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
	) => {
		if (input.entrypoint !== application.http.entrypoint)
			throw new AlchemyIacError(
				"RIVET_SOURCE_MISMATCH",
				"the application entrypoint does not match its runtime",
			);
		return {
			...input,
			entrypoint: application.http.entrypoint,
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
			limitations: Object.freeze([
				"Only the captured application and its one schedule dependency are bound in this pool.",
			]),
			validateGraph,
			validate: (
				input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
			) => {
				const dependency = input.dependencyDeclarations[scheduleName];
				if (
					!matches() ||
					input.bindleName !== bindleName ||
					!namesEqual(input.declaration.dependsOn, ["schedule"]) ||
					!namesEqual(Object.keys(input.dependencyDeclarations), [
						scheduleName,
					]) ||
					dependency === undefined ||
					!validSchedule(dependency)
				)
					throw new AlchemyIacError(
						"BINDLE_GRAPH_UNSUPPORTED",
						"the application schedule dependency does not match its runtime",
					);
				base[kind].validate(withoutDependencies(input));
			},
			build: (input: SchedulerMapperBuildInput<Requirements>) => {
				const dependency = input.dependencyDeclarations[scheduleName];
				if (
					!matches() ||
					input.bindleName !== bindleName ||
					!namesEqual(input.declaration.dependsOn, ["schedule"]) ||
					!namesEqual(Object.keys(input.dependencyDeclarations), [
						scheduleName,
					]) ||
					dependency === undefined ||
					!validSchedule(dependency) ||
					!namesEqual(Object.keys(input.dependencies), [scheduleName])
				)
					throw new AlchemyIacError(
						"BINDLE_GRAPH_UNSUPPORTED",
						"the application schedule dependency does not match its runtime",
					);
				base[kind].validate(withoutDependencies(input));
				const primary = input.dependencies[scheduleName];
				if (primary === undefined)
					throw new AlchemyIacError(
						"BINDLE_GRAPH_UNSUPPORTED",
						"the shared schedule resource is missing",
					);
				return Effect.succeed({
					primary,
					resources: [],
					sharedDependency: scheduleName,
					boundDependencies: [scheduleName],
					boundEntrypoint: application.http.entrypoint,
				});
			},
		});
	const schedule: AlchemyPrimitiveMapper<
		RivetHttpEntrypoint,
		Requirements,
		Providers
	> = Object.freeze({
		resourceTypes: Object.freeze(["Rivet.DurableObject"]),
		operations: Object.freeze([]),
		annotations: Object.freeze([]),
		bindsEntrypoint: false,
		limitations: Object.freeze([
			"The schedule shares the application's verified pool; host fencing, storage bounds and pricing coverage are required.",
			"Intervals below five seconds, explicit start times and jitter are unsupported.",
			"Cron uses UTC with numeric, wildcard or wildcard-step minute, hour and month fields.",
			"Day-of-month 1–31 or weekday 0–6 may use numeric or wildcard-step values, but not both; impossible dates are denied.",
			"Weekdays also accept SUN, MON, TUE, WED, THU, FRI and SAT.",
			"Weekday numeric or uppercase named ranges must ascend; mixed endpoints are unsupported.",
			"Individual scheduling calls do not perform budget admission.",
		]),
		validateGraph,
		validate: validateSchedule,
		build: (input: SchedulerMapperBuildInput<Requirements>) => {
			validateSchedule(input);
			if (Object.keys(input.dependencies).length !== 0)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"the schedule cannot bind dependencies",
				);
			const declaration: PrimitiveDeclaration = {
				kind: source.kind,
				name: applicationName,
				stableId: `${source.kind}:${applicationName}`,
				declaredAllow: [],
				dependsOn: [],
				annotations: [],
			};
			return base[source.kind]
				.build({
					bindleName: input.bindleName,
					requirements: input.requirements,
					declaration,
					entrypoint: application.http.entrypoint,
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
		schedule,
	});
}
