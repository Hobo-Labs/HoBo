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
	isRivetHttpJobApplication,
	type RivetHttpJobApplication,
	type RivetJobHttpEntrypoint,
} from "./rivet-http-job.js";
import { hasDisabledJobReplay } from "./rivet-job-mapper.js";
import {
	createRivetMultiPoolPrimitiveMappers,
	type RivetPoolSource,
} from "./rivet-multi.js";
import type { RivetHttpEntrypoint } from "./rivet-runtime.js";

type JobMapperBuildInput<Requirements> = Parameters<
	AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers>["build"]
>[0];

export interface RivetHttpJobMapperOptions
	extends RivetPoolSource<RivetJobHttpEntrypoint> {
	readonly bindleName: string;
	readonly application: RivetHttpJobApplication;
	readonly verifyPool: (
		claim: RivetPoolSource<RivetJobHttpEntrypoint> & {
			readonly application: RivetHttpJobApplication;
		},
	) => boolean;
}

export function createRivetHttpJobMappers<Requirements>(
	options: RivetHttpJobMapperOptions,
): Readonly<
	Record<
		"api" | "web" | "service" | "ui" | "job",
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
		!isRivetHttpJobApplication(application) ||
		typeof bindleName !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(bindleName) ||
		typeof verifyPool !== "function" ||
		types.isProxy(verifyPool)
	)
		throw new AlchemyIacError(
			"RIVET_POOL_UNVERIFIED",
			"a verified job application and pool are required",
		);
	const source = bindRivetHttpSource(options.source);
	const pool = Object.freeze({ source, poolDigest, isolationDigest, poolHost });
	const matches = () => {
		try {
			const registry = inspectRivetRegistry(source.registry);
			return (
				isRivetHttpJobApplication(application) &&
				source.binding === application.http &&
				source.resourceName === application.http.actorName &&
				source.sourceFence.environmentDigest ===
					application.job.semanticDigest &&
				registry?.names.length === 2 &&
				registry.actor(application.http.actorName) === application.http.actor &&
				registry.actor(application.job.actorName) === application.job.actor
			);
		} catch {
			return false;
		}
	};
	const base = createRivetMultiPoolPrimitiveMappers<
		RivetJobHttpEntrypoint,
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
	const jobName = application.job.actorName;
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
		const job = graph.nodes[jobName];
		if (
			!matches() ||
			graph.bindleName !== bindleName ||
			app === undefined ||
			app.declaration.kind !== source.kind ||
			!namesEqual(app.dependencies, [jobName]) ||
			job === undefined ||
			job.declaration.kind !== "job" ||
			job.dependencies.length !== 0 ||
			!hasDisabledJobReplay(job.declaration.annotations) ||
			!namesEqual(job.declaration.declaredAllow, ["submit"])
		)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				"the job and application graph does not match the verified runtime",
			);
		for (const [name, row] of Object.entries(graph.nodes))
			if (
				(row.declaration.kind === "job" && name !== jobName) ||
				(name !== applicationName && includesBounded(row.dependencies, jobName))
			)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"the job is bound to another resource",
				);
	};
	const validJob = (declaration: PrimitiveDeclaration) =>
		declaration.kind === "job" &&
		declaration.name === jobName &&
		declaration.stableId === `job:${jobName}` &&
		declaration.dependsOn.length === 0 &&
		hasDisabledJobReplay(declaration.annotations) &&
		namesEqual(declaration.declaredAllow, ["submit"]);
	const validateJob = (
		input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
	) => {
		if (
			!matches() ||
			input.bindleName !== bindleName ||
			!validJob(input.declaration) ||
			input.entrypoint !== undefined ||
			Object.keys(input.dependencyDeclarations).length !== 0
		)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				"the job does not match the verified runtime",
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
				"Only the captured application and its one job dependency are bound in this pool.",
			]),
			validateGraph,
			validate: (
				input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
			) => {
				const dependency = input.dependencyDeclarations[jobName];
				if (
					!matches() ||
					input.bindleName !== bindleName ||
					!namesEqual(input.declaration.dependsOn, ["job"]) ||
					!namesEqual(Object.keys(input.dependencyDeclarations), [jobName]) ||
					dependency === undefined ||
					!validJob(dependency)
				)
					throw new AlchemyIacError(
						"BINDLE_GRAPH_UNSUPPORTED",
						"the application job dependency does not match its runtime",
					);
				base[kind].validate(withoutDependencies(input));
			},
			build: (input: JobMapperBuildInput<Requirements>) => {
				const dependency = input.dependencyDeclarations[jobName];
				if (
					!matches() ||
					input.bindleName !== bindleName ||
					!namesEqual(input.declaration.dependsOn, ["job"]) ||
					!namesEqual(Object.keys(input.dependencyDeclarations), [jobName]) ||
					dependency === undefined ||
					!validJob(dependency) ||
					!namesEqual(Object.keys(input.dependencies), [jobName])
				)
					throw new AlchemyIacError(
						"BINDLE_GRAPH_UNSUPPORTED",
						"the application job dependency does not match its runtime",
					);
				base[kind].validate(withoutDependencies(input));
				const primary = input.dependencies[jobName];
				if (primary === undefined)
					throw new AlchemyIacError(
						"BINDLE_GRAPH_UNSUPPORTED",
						"the shared job resource is missing",
					);
				return Effect.succeed({
					primary,
					resources: [],
					sharedDependency: jobName,
					boundDependencies: [jobName],
					boundEntrypoint: application.http.entrypoint,
				});
			},
		});
	const job: AlchemyPrimitiveMapper<
		RivetHttpEntrypoint,
		Requirements,
		Providers
	> = Object.freeze({
		resourceTypes: Object.freeze(["Rivet.DurableObject"]),
		operations: Object.freeze(["submit"]),
		annotations: Object.freeze(["hobo:session-replay"]),
		bindsEntrypoint: false,
		limitations: Object.freeze([
			"The job shares the application's verified pool; host fencing, storage bounds and pricing coverage are required.",
			"Job submission may be uncertain and does not report completion.",
			"Verified delivery recovers a lost receipt; other pending attempts remain unknown.",
			"Native delivery may retry; handlers must tolerate repeated execution.",
			"Individual submissions do not perform budget admission.",
		]),
		validateGraph,
		validate: validateJob,
		build: (input: JobMapperBuildInput<Requirements>) => {
			validateJob(input);
			if (Object.keys(input.dependencies).length !== 0)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"the job cannot bind dependencies",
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
		job,
	});
}
