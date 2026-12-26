import type { HttpTransport } from "@hobo/core";
import { compareCodeUnits } from "@hobo/core/order";

import { CHAOS_FAULTS, type ChaosFault, chaosTransport } from "./chaos.js";
import { fetchFromTransport } from "./pact-chaos.js";

export type StepFailure = ChaosFault | "crash";
export type StepRetry = "same-process" | "new-process";

export interface StepFailureWorld {
	readonly transport: HttpTransport;
	readonly inventory: () => readonly string[];
}

export interface StepFailureSubject {
	readonly label: string;
	readonly world: () => StepFailureWorld;
	readonly startProcess: (bound: {
		readonly transport: HttpTransport;
		readonly fetchImpl: typeof fetch;
	}) => () => Promise<void>;
	readonly expected: readonly string[];
}

export interface StepFailureResult {
	readonly label: string;
	readonly step: number;
	readonly failure: StepFailure;
	readonly failedAttempts: number;
	readonly retry: StepRetry;
	readonly violations: readonly string[];
}

export class StepFailureSubjectError extends Error {
	readonly code = "STEP_FAILURE_SUBJECT_INVALID";
	constructor(message: string) {
		super(message);
		this.name = "StepFailureSubjectError";
	}
}

interface Scenario {
	readonly step: number;
	readonly failure: StepFailure;
	readonly failedAttempts: number;
	readonly retry: StepRetry;
}

export async function runStepFailures(
	subject: StepFailureSubject,
): Promise<readonly StepFailureResult[]> {
	const steps = await countSteps(subject);
	const results: StepFailureResult[] = [];
	for (let step = 0; step < steps; step += 1) {
		for (const failure of [...CHAOS_FAULTS, "crash"] as const) {
			const retries: readonly StepRetry[] =
				failure === "crash" ? ["new-process"] : ["same-process", "new-process"];
			for (const retry of retries) {
				for (const failedAttempts of [1, 2]) {
					results.push(
						await runScenario(subject, {
							step,
							failure,
							failedAttempts,
							retry,
						}),
					);
				}
			}
		}
	}
	return results;
}

export function stepFailureViolations(
	results: readonly StepFailureResult[],
): readonly string[] {
	return results.flatMap(
		({ label, step, failure, failedAttempts, retry, violations }) =>
			violations.map(
				(violation) =>
					`${label} [${failure} @${step} x${failedAttempts}, ${retry} retry]: ${violation}`,
			),
	);
}

async function countSteps(subject: StepFailureSubject): Promise<number> {
	const world = subject.world();
	const before = world.inventory();
	const recorded = chaosTransport(world.transport);
	await start(subject, recorded.transport)();
	const drift = inventoryDrift(world.inventory(), subject.expected);
	if (drift.length > 0) {
		throw new StepFailureSubjectError(
			`${subject.label} without a failure: ${drift.join("; ")}`,
		);
	}
	if (inventoryDrift(before, subject.expected).length < 2) {
		throw new StepFailureSubjectError(
			`${subject.label} must create at least two resources, or no step can strand an earlier one`,
		);
	}
	return recorded.calls.length;
}

async function runScenario(
	subject: StepFailureSubject,
	scenario: Scenario,
): Promise<StepFailureResult> {
	const world = subject.world();
	let active: HttpTransport = world.transport;
	const newProcess = () => start(subject, (request) => active(request));
	let operate = newProcess();
	let firstFailureFired = false;
	for (let attempt = 0; attempt < scenario.failedAttempts; attempt += 1) {
		const failing = failAt(world.transport, scenario);
		active = failing.transport;
		await rejects(operate);
		if (attempt === 0) firstFailureFired = failing.fired();
		if (scenario.retry === "new-process") operate = newProcess();
	}
	active = world.transport;
	const violations: string[] = [];
	if (!firstFailureFired) violations.push("the failure never fired");
	if (await rejects(operate)) violations.push("the retry did not converge");
	violations.push(...inventoryDrift(world.inventory(), subject.expected));
	return { label: subject.label, ...scenario, violations };
}

function start(subject: StepFailureSubject, transport: HttpTransport) {
	return subject.startProcess({
		transport,
		fetchImpl: fetchFromTransport(transport),
	});
}

function failAt(inner: HttpTransport, { step, failure }: Scenario) {
	if (failure !== "crash") {
		const chaos = chaosTransport(inner, [{ at: step, fault: failure }]);
		return {
			transport: chaos.transport,
			fired: () => chaos.fired.length > 0,
		};
	}
	let calls = 0;
	const transport: HttpTransport = async (request) => {
		const call = calls;
		calls += 1;
		if (call < step) return inner(request);
		if (call === step) await inner(request);
		throw new Error("chaos: the process stopped");
	};
	return { transport, fired: () => calls > step };
}

async function rejects(operate: () => Promise<void>): Promise<boolean> {
	try {
		await operate();
		return false;
	} catch {
		return true;
	}
}

function inventoryDrift(
	observed: readonly string[],
	expected: readonly string[],
): readonly string[] {
	const count = (entries: readonly string[], identity: string) =>
		entries.filter((entry) => entry === identity).length;
	return [...new Set([...observed, ...expected])]
		.sort(compareCodeUnits)
		.flatMap((identity) => {
			const has = count(observed, identity);
			const wants = count(expected, identity);
			return has === wants
				? []
				: [`${identity}: expected ${wants}, found ${has}`];
		});
}
