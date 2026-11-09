import {
	type CapabilityBindingInput,
	createConnectivityRegistry,
	STANDARD_CONNECTIVITY,
} from "@hobo/bindings";
import { queue as queueResource } from "@hobo/bindles";
import {
	type ComponentHostEvent,
	capability,
	type DeploymentPhase,
	type JsonValue,
	parseIdempotencyKey,
	parseQueueName,
} from "@hobo/core";
import { describe, expect, it } from "vitest";

import {
	BINDING_ERROR_CODES,
	BindingAliasDuplicateError,
	BindingEngineUnavailableError,
	type BindingError,
	BindingGranularityError,
	BindingOperationUnknownError,
	BindingProjectionError,
	BindingRequestError,
	type BindingRequestInput,
	createBindingsMembrane,
	createLocalQueueEngine,
	createRuntimeLocalComponentHost,
	type ErasedBindings,
	type LocalBindingEngine,
	parseBindingRequest,
	type ParsedBindingRequest,
} from "../src/index.js";
import { createRuntimeLocalQueueClock } from "../src/replay.js";

/** Real producers only: bindle `.allow()` descriptor + the connectivity registry. */
const IN_PROCESS = STANDARD_CONNECTIVITY.find(
	(c) => c.projection === "in-process",
);
if (!IN_PROCESS) throw new Error("standard in-process connectivity missing");
const LOCAL_QUEUE_PROFILE = IN_PROCESS.consumesBindingProfiles[0];
if (!LOCAL_QUEUE_PROFILE) throw new Error("in-process profile missing");

const registry = createConnectivityRegistry(STANDARD_CONNECTIVITY);
function must<T>(value: T | undefined, what: string): T {
	if (value === undefined) throw new Error(`fixture missing: ${what}`);
	return value;
}

const connectivity = must(
	registry.resolve({
		bindingProfileRef: LOCAL_QUEUE_PROFILE,
		runtimeModel: "wasm",
		providerId: "local",
	})[0],
	"registry-resolved local queue connectivity",
);
const key = (value: string) => parseIdempotencyKey(value);

const jobsDescriptor = queueResource("jobs")
	.allow("enqueue", "dequeue")
	.toDescriptor();

function bindingInput(
	overrides: Partial<CapabilityBindingInput> = {},
): CapabilityBindingInput {
	return {
		schemaVersion: "hobo.capability-binding/v1",
		id: "binding-jobs",
		resourceRef: jobsDescriptor.stableId,
		capabilityProfileRef: capability.queue.atLeastOnce,
		// SAFETY: fixture guard above proves the registered profile ref exists.
		bindingProfileRef: LOCAL_QUEUE_PROFILE as string,
		type: "queue",
		endpoints: [
			{ protocol: "https", addressRef: { host: "localhost", tls: false } },
		],
		renewable: false,
		rotationSupported: false,
		revocationSupported: false,
		producerEvidenceRef: "evidence:local",
		...overrides,
	};
}

function request(
	overrides: Partial<BindingRequestInput> = {},
): BindingRequestInput {
	return {
		alias: "jobs",
		binding: bindingInput(),
		connectivity,
		allow: jobsDescriptor.declaredAllow,
		operations: ["enqueue", "dequeue"],
		...overrides,
	};
}

function setup(wrap?: (engine: LocalBindingEngine) => LocalBindingEngine) {
	const qc = createRuntimeLocalQueueClock();
	const base = createLocalQueueEngine(qc.queue);
	const membrane = createBindingsMembrane({
		engines: [wrap ? wrap(base) : base],
	});
	return { qc, membrane };
}

describe("ctx.bindings membrane (ADR-0158 init phase)", () => {
	it("serves a real-producer request end to end", async () => {
		const { membrane } = setup();
		const { bindings } = await membrane.activate([
			{
				alias: "jobs",
				binding: bindingInput(),
				connectivity,
				allow: jobsDescriptor.declaredAllow,
				operations: ["enqueue", "dequeue"],
			},
		]);
		const q = parseQueueName("jobs");
		await must(bindings.jobs, "jobs").enqueue(
			q,
			{ n: 1 },
			{ idempotencyKey: key("k1") },
		);
		expect(must(bindings.jobs, "jobs").dequeue(q)).toHaveLength(1);
		expect(Object.getPrototypeOf(bindings)).toBeNull();
		expect(Object.isFrozen(bindings)).toBe(true);
	});

	it("types the client as exactly the requested operations", async () => {
		const { membrane } = setup();
		const { bindings } = await membrane.activate([
			{ ...request(), alias: "jobs", operations: ["dequeue"] },
		]);
		expect(bindings.jobs.dequeue).toBeTypeOf("function");
		// @ts-expect-error enqueue was not requested, so it is absent from the type
		expect(bindings.jobs.enqueue).toBeUndefined();
	});

	it("derives handle/complete/release from dequeue and signal from enqueue", async () => {
		const { membrane } = setup();
		const { bindings } = await membrane.activate([
			request({
				alias: "reader",
				allow: ["dequeue"],
				operations: ["handle", "complete", "release"],
			}),
			request({ alias: "sender", allow: ["enqueue"], operations: ["signal"] }),
		]);
		expect(must(bindings.reader, "reader").handle).toBeTypeOf("function");
		expect(must(bindings.sender, "sender").signal).toBeTypeOf("function");
		await expect(
			membrane.activate([
				request({ allow: ["enqueue"], operations: ["complete"] }),
			]),
		).rejects.toBeInstanceOf(BindingGranularityError);
	});

	it("dedupes requested operations and allow verbs", () => {
		const parsed = parseBindingRequest(
			request({
				allow: ["dequeue", "enqueue", "dequeue"],
				operations: ["enqueue", "enqueue", "dequeue"],
			}),
		);
		expect(parsed.parsed).toBe(true);
		expect(parsed.operations).toEqual(["dequeue", "enqueue"]);
		expect(parsed.allow).toEqual(["dequeue", "enqueue"]);
	});

	it("refuses a binding the connectivity cannot consume", async () => {
		const { membrane } = setup();
		await expect(
			membrane.activate([
				request({
					binding: bindingInput({ bindingProfileRef: "binding.postgresql/v1" }),
				}),
			]),
		).rejects.toBeInstanceOf(BindingProjectionError);
	});

	it("refuses a non in-process projection on the local lane", async () => {
		const { membrane } = setup();
		const wasi = STANDARD_CONNECTIVITY.find(
			(c) => c.projection === "wasi-config",
		);
		if (!wasi) throw new Error("fixture");
		await expect(
			membrane.activate([
				request({
					connectivity: {
						...wasi,
						// SAFETY: fixture guard above proves the registered ref exists.
						consumesBindingProfiles: [LOCAL_QUEUE_PROFILE as string],
					},
				}),
			]),
		).rejects.toBeInstanceOf(BindingProjectionError);
	});

	it("refuses read-write where .allow() grants dequeue only, naming each op once", async () => {
		const { membrane } = setup();
		const err = await membrane
			.activate([
				request({
					allow: ["dequeue"],
					operations: ["enqueue", "signal", "dequeue"],
				}),
			])
			.catch((error: BindingError) => error);
		expect(err).toBeInstanceOf(BindingGranularityError);
		// SAFETY: the instanceof assertion above pins the concrete class.
		expect((err as BindingGranularityError).message).toContain(
			"enqueue, signal outside .allow([dequeue])",
		);
	});

	it("rejects an operation outside the client vocabulary at the parser", () => {
		expect(() =>
			parseBindingRequest({
				...request(),
				// @ts-expect-error "drop" is not a QueueOperation
				operations: ["drop"],
			}),
		).toThrow(BindingRequestError);
	});

	describe("parser runtime soundness (malformed values -> BindingRequestError)", () => {
		const cases: Array<[string, () => ParsedBindingRequest]> = [
			// @ts-expect-error null alias is not a string
			["null alias", () => parseBindingRequest({ ...request(), alias: null })],
			// @ts-expect-error undefined alias is not a string
			[
				"undefined alias",
				() => parseBindingRequest({ ...request(), alias: undefined }),
			],
			[
				"null operations",
				// @ts-expect-error null operations is not an array
				() => parseBindingRequest({ ...request(), operations: null }),
			],
			[
				"null allow",
				// @ts-expect-error null allow is not an array
				() => parseBindingRequest({ ...request(), allow: null }),
			],
			[
				"null connectivity",
				// @ts-expect-error null connectivity is not an object
				() => parseBindingRequest({ ...request(), connectivity: null }),
			],
			[
				"connectivity with unknown projection",
				() =>
					parseBindingRequest({
						...request(),
						// @ts-expect-error projection outside the closed set
						connectivity: { ...connectivity, projection: "carrier-pigeon" },
					}),
			],
			[
				"connectivity with non-array consumesBindingProfiles",
				() =>
					parseBindingRequest({
						...request(),
						// @ts-expect-error consumesBindingProfiles must be an array
						connectivity: { ...connectivity, consumesBindingProfiles: null },
					}),
			],
			[
				"non-string operation entry",
				() =>
					parseBindingRequest({
						...request(),
						// @ts-expect-error entries must be strings
						operations: [null],
					}),
			],
		];
		for (const [name, run] of cases) {
			it(`rejects ${name}`, () => {
				expect(run).toThrow(BindingRequestError);
			});
		}
	});

	it("reports an engine-surface gap as unknown, distinct from granularity", async () => {
		const { membrane } = setup((engine) => ({
			...engine,
			grants: { enqueue: ["enqueue"] },
		}));
		await expect(
			membrane.activate([
				request({ allow: ["dequeue", "enqueue"], operations: ["dequeue"] }),
			]),
		).rejects.toBeInstanceOf(BindingOperationUnknownError);
	});

	it("fails closed when no engine has a client surface", async () => {
		const { membrane } = setup();
		await expect(
			membrane.activate([
				request({
					binding: bindingInput({
						capabilityProfileRef: capability.data.sqlite,
					}),
				}),
			]),
		).rejects.toBeInstanceOf(BindingEngineUnavailableError);
	});

	it("fails closed on a malformed engine that returns {}", async () => {
		const { membrane } = setup((engine) => ({ ...engine, create: () => ({}) }));
		await expect(membrane.activate([request()])).rejects.toBeInstanceOf(
			BindingEngineUnavailableError,
		);
	});

	it("constructs once per activation across many served calls", async () => {
		let constructed = 0;
		const { membrane } = setup((engine) => ({
			...engine,
			create(input) {
				constructed += 1;
				return engine.create(input);
			},
		}));
		const act = await membrane.activate([request()]);
		expect(constructed).toBe(1);
		const q = parseQueueName("jobs");
		await must(act.bindings.jobs, "jobs").enqueue(q, 1, {
			idempotencyKey: key("a"),
		});
		await must(act.bindings.jobs, "jobs").enqueue(q, 2, {
			idempotencyKey: key("b"),
		});
		must(act.bindings.jobs, "jobs").dequeue(q);
		expect(constructed).toBe(1);
		expect(act.bindings.jobs).toBe(act.bindings.jobs);
		await membrane.activate([request()]);
		expect(constructed).toBe(2);
	});

	it("rejects a duplicate alias with its own error code", async () => {
		const { membrane } = setup();
		const err = await membrane
			.activate([request(), request()])
			.catch((error: BindingError) => error);
		expect(err).toBeInstanceOf(BindingAliasDuplicateError);
		// SAFETY: the instanceof assertion above pins the concrete class.
		expect((err as BindingAliasDuplicateError).code).toBe(
			"BINDING_ALIAS_DUPLICATE",
		);
	});

	it.each([
		"__proto__",
		"constructor",
		"prototype",
		"",
		"9x",
		"a b",
	])("rejects alias %j", async (alias) => {
		const { membrane } = setup();
		await expect(
			membrane.activate([request({ alias }), request({ alias })]),
		).rejects.toBeInstanceOf(BindingRequestError);
		expect(Object.getPrototypeOf({})).toBe(Object.prototype);
	});

	it("raises only codes from the closed union", () => {
		expect(BINDING_ERROR_CODES).toEqual([
			"BINDING_REQUEST_INVALID",
			"BINDING_ALIAS_DUPLICATE",
			"BINDING_PROJECTION_INVALID",
			"BINDING_OPERATION_UNKNOWN",
			"BINDING_GRANULARITY_CONTRADICTION",
			"BINDING_ENGINE_UNAVAILABLE",
		]);
	});
});

describe("component host activation seam", () => {
	function hostWith(wrap?: (engine: LocalBindingEngine) => LocalBindingEngine) {
		const { membrane, qc } = setup(wrap);
		const journal: ComponentHostEvent[] = [];
		const host = createRuntimeLocalComponentHost({
			appendEvent: (event) => journal.push(event),
			bindings: membrane,
		});
		return { host, journal, qc };
	}

	interface ObservedHandlerCtx {
		phase?: DeploymentPhase;
		hasEnqueue?: boolean;
	}
	const seen: ObservedHandlerCtx = {};
	const component = {
		parsed: true as const,
		id: "worker",
		imports: [],
		exports: {
			"wasi:http/incoming-handler@0.2.0": {
				// SAFETY: ComponentExport takes JsonValue args; the host passes (request, ctx).
				handle: (async (
					_request: JsonValue,
					ctx: { phase: DeploymentPhase; bindings: ErasedBindings },
				) => {
					seen.phase = ctx.phase;
					seen.hasEnqueue = ctx.bindings.jobs?.enqueue !== undefined;
					return { status: 200, headers: [], body: "ok" };
				}) as never,
			},
		},
	};

	it("materializes ctx.bindings before serving; one construction for many calls", async () => {
		let constructed = 0;
		const { host, journal, qc } = hostWith((engine) => ({
			...engine,
			create(input) {
				constructed += 1;
				return engine.create(input);
			},
		}));
		const before = JSON.stringify(qc.snapshot());
		await host.activateComponent(component, [request()]);
		expect(constructed).toBe(1);
		for (let i = 0; i < 3; i += 1) {
			await host.handleHttp("worker", {
				method: "GET",
				path: "/",
				headers: [],
				body: "",
			});
		}
		expect(constructed).toBe(1);
		expect(seen).toEqual({ phase: "handle", hasEnqueue: true });
		// ADR-0158 §5: activation journals only the host's own load/invoke facts.
		expect(new Set(journal.map((e) => e.type))).toEqual(
			new Set(["component.Loaded", "component.Invoked"]),
		);
		expect(JSON.stringify(qc.snapshot())).toBe(before);
	});

	it("fails closed before loading when a binding is refused", async () => {
		const { host, journal } = hostWith();
		await expect(
			host.activateComponent(component, [
				request({ allow: ["dequeue"], operations: ["enqueue"] }),
			]),
		).rejects.toBeInstanceOf(BindingGranularityError);
		expect(host.lifecycle("worker").state).toBe("missing");
		expect(journal).toEqual([]);
	});

	it("requires a membrane to activate", async () => {
		const host = createRuntimeLocalComponentHost({ appendEvent: () => {} });
		await expect(host.activateComponent(component, [])).rejects.toMatchObject({
			message: expect.stringContaining("bindings_membrane_required"),
		});
	});
});
