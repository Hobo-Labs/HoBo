import {
	type CapabilityBinding,
	type ConnectivityImplementation,
	STANDARD_CONNECTIVITY,
} from "@hobo/bindings";
import { capability, parseQueueName } from "@hobo/core";
import { describe, expect, it } from "vitest";

import {
	BindingEngineUnavailableError,
	BindingGranularityError,
	BindingProjectionError,
	type BindingRequest,
	createBindingsMembrane,
	createLocalQueueEngine,
} from "../src/index.js";
import { createRuntimeLocalQueueClock } from "../src/replay.js";

const QUEUE_PROFILE = capability.queue.atLeastOnce;

const IN_PROCESS: ConnectivityImplementation = {
	id: "local.in-process/v1",
	consumesBindingProfiles: ["binding.local-queue/v1"],
	runtimeModels: ["wasm"],
	projection: "in-process",
	sourceRefs: [],
};

function binding(
	overrides: Partial<CapabilityBinding> = {},
): CapabilityBinding {
	return {
		schemaVersion: "hobo.capability-binding/v1",
		id: "binding-jobs",
		resourceRef: "jobs",
		capabilityProfileRef: QUEUE_PROFILE,
		bindingProfileRef: "binding.local-queue/v1",
		type: "queue",
		endpoints: [
			{
				protocol: "https",
				addressRef: { host: "localhost", tls: false },
			},
		],
		renewable: false,
		rotationSupported: false,
		revocationSupported: false,
		producerEvidenceRef: "evidence:local",
		...overrides,
	};
}

function request(overrides: Partial<BindingRequest> = {}): BindingRequest {
	return {
		alias: "jobs",
		binding: binding(),
		connectivity: IN_PROCESS,
		allow: ["enqueue", "dequeue"],
		operations: ["enqueue", "dequeue"],
		...overrides,
	};
}

function setup() {
	const qc = createRuntimeLocalQueueClock();
	const membrane = createBindingsMembrane({
		engines: [createLocalQueueEngine(qc.queue)],
	});
	return { qc, membrane };
}

describe("ctx.bindings membrane (ADR-0158 init phase)", () => {
	it("(a) returns a typed client per alias, not a string/URL", async () => {
		const { membrane } = setup();
		const { bindings } = await membrane.activate([request()]);
		expect(bindings.jobs).toBeInstanceOf(Object);
		expect(bindings.jobs.enqueue).toBeInstanceOf(Function);
		expect(bindings.jobs.dequeue).toBeInstanceOf(Function);
		const q = parseQueueName("jobs");
		const sent = await bindings.jobs.enqueue(
			q,
			{ n: 1 },
			{ idempotencyKey: "k1" },
		);
		expect(sent).toBeDefined();
		expect(bindings.jobs.dequeue(q)).toHaveLength(1);
	});

	it("(a) exposes only requested operations", async () => {
		const { membrane } = setup();
		const { bindings } = await membrane.activate([
			request({ operations: ["dequeue"] }),
		]);
		expect(bindings.jobs.dequeue).toBeTypeOf("function");
		expect(bindings.jobs.enqueue).toBeUndefined();
	});

	it("(b) refuses a binding the connectivity projection cannot consume", async () => {
		const { membrane } = setup();
		await expect(
			membrane.activate([
				request({
					binding: binding({ bindingProfileRef: "binding.postgresql/v1" }),
				}),
			]),
		).rejects.toBeInstanceOf(BindingProjectionError);
	});

	it("(b) refuses a non in-process projection on the local lane", async () => {
		const { membrane } = setup();
		const hyperdrive = STANDARD_CONNECTIVITY[0];
		if (!hyperdrive) throw new Error("fixture");
		await expect(
			membrane.activate([
				request({
					connectivity: {
						...hyperdrive,
						consumesBindingProfiles: ["binding.local-queue/v1"],
					},
				}),
			]),
		).rejects.toBeInstanceOf(BindingProjectionError);
	});

	it("(c) refuses read-write client where .allow() grants reads only", async () => {
		const { membrane } = setup();
		await expect(
			membrane.activate([
				request({ allow: ["dequeue"], operations: ["enqueue", "dequeue"] }),
			]),
		).rejects.toBeInstanceOf(BindingGranularityError);
	});

	it("(c) refuses operations the engine does not offer", async () => {
		const { membrane } = setup();
		await expect(
			membrane.activate([request({ allow: ["drop"], operations: ["drop"] })]),
		).rejects.toBeInstanceOf(BindingGranularityError);
	});

	it("fails closed with a typed error when no engine has a client surface", async () => {
		const { membrane } = setup();
		await expect(
			membrane.activate([
				request({
					binding: binding({ capabilityProfileRef: capability.data.sqlite }),
				}),
			]),
		).rejects.toBeInstanceOf(BindingEngineUnavailableError);
	});

	it("(d) constructs each client exactly once per activation, before serving", async () => {
		let constructed = 0;
		const qc = createRuntimeLocalQueueClock();
		const base = createLocalQueueEngine(qc.queue);
		const membrane = createBindingsMembrane({
			engines: [
				{
					...base,
					create(input) {
						constructed += 1;
						return base.create(input);
					},
				},
			],
		});
		const act = await membrane.activate([request()]);
		expect(constructed).toBe(1);
		const q = parseQueueName("jobs");
		await act.bindings.jobs.enqueue(q, 1, { idempotencyKey: "a" });
		await act.bindings.jobs.enqueue(q, 2, { idempotencyKey: "b" });
		expect(constructed).toBe(1);
		// identity-stable: same client each access
		expect(act.bindings.jobs).toBe(act.bindings.jobs);
		expect(Object.isFrozen(act.bindings)).toBe(true);
	});

	it("(d) rejects duplicate aliases", async () => {
		const { membrane } = setup();
		await expect(
			membrane.activate([request(), request()]),
		).rejects.toBeInstanceOf(BindingProjectionError);
	});

	it("(e) emits no control-plane event per activation (no sink exists; runtime state untouched)", async () => {
		const { membrane, qc } = setup();
		const before = JSON.stringify(qc.snapshot());
		await membrane.activate([request()]);
		await membrane.activate([request()]);
		expect(JSON.stringify(qc.snapshot())).toBe(before);
		// ADR-0158 §5: the membrane has no event-sink option by construction.
		expect(Object.keys(membrane)).toEqual(["activate"]);
	});
});
