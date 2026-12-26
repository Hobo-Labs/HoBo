import type { HttpTransport } from "@hobo/core";
import { describe, expect, it } from "vitest";
import {
	runStepFailures,
	type StepFailureSubject,
	stepFailureViolations,
} from "../src/index.js";

const ORIGIN = "https://provider.example.test";
const WANTED = ["pool-a", "pool-b", "balancer"];
const FOREIGN = "owner-pool";

function world() {
	const resources = [FOREIGN];
	const transport: HttpTransport = async ({ method, url }) => {
		const name = new URL(url).pathname.slice(1);
		if (method === "POST") resources.push(name);
		if (method === "DELETE") resources.splice(resources.indexOf(name), 1);
		return { status: 200, headers: {}, body: JSON.stringify(resources) };
	};
	return { transport, inventory: () => [...resources] };
}

async function send(
	fetchImpl: typeof fetch,
	method: string,
	name = "",
): Promise<readonly string[]> {
	const response = await fetchImpl(`${ORIGIN}/${name}`, { method });
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	return response.json();
}

function subject(
	label: string,
	operate: (fetchImpl: typeof fetch) => Promise<void>,
	expected: readonly string[] = [FOREIGN, ...WANTED],
): StepFailureSubject {
	return {
		label,
		world,
		startProcess:
			({ fetchImpl }) =>
			() =>
				operate(fetchImpl),
		expected,
	};
}

const blindCreates = subject("blind creates", async (fetchImpl) => {
	for (const name of WANTED) await send(fetchImpl, "POST", name);
});

const createsMissing = subject("creates what is missing", async (fetchImpl) => {
	const existing = await send(fetchImpl, "GET");
	for (const name of WANTED)
		if (!existing.includes(name)) await send(fetchImpl, "POST", name);
});

const cleansUp = subject("cleans up after a failure", async (fetchImpl) => {
	const created: string[] = [];
	try {
		for (const name of WANTED) {
			await send(fetchImpl, "POST", name);
			created.push(name);
		}
	} catch (error) {
		for (const name of created) await send(fetchImpl, "DELETE", name);
		throw error;
	}
});

describe("runStepFailures", () => {
	it("accepts an operation that finds what an earlier attempt created", async () => {
		const results = await runStepFailures(createsMissing);

		expect(results).toHaveLength(4 * (6 * 2 + 1) * 2);
		expect(stepFailureViolations(results)).toEqual([]);
	});

	it("reports resources that blind creates strand", async () => {
		const violations = stepFailureViolations(
			await runStepFailures(blindCreates),
		);

		expect(violations).toContain(
			"blind creates [network-error @1 x1, same-process retry]: pool-a: expected 1, found 2",
		);
		expect(violations).toContain(
			"blind creates [crash @0 x2, new-process retry]: pool-a: expected 1, found 3",
		);
	});

	it("reports a cleanup that misses a create whose response was lost", async () => {
		const violations = stepFailureViolations(await runStepFailures(cleansUp));

		expect(violations).toContain(
			"cleans up after a failure [malformed-body @1 x1, new-process retry]: pool-b: expected 1, found 2",
		);
		expect(violations.some((entry) => entry.includes("network-error"))).toBe(
			false,
		);
	});

	it("reports a retry that disturbs a resource it did not create", async () => {
		const takesForeign = subject("deletes strangers", async (fetchImpl) => {
			const existing = await send(fetchImpl, "GET");
			if (existing.includes("pool-a") && existing.includes(FOREIGN))
				await send(fetchImpl, "DELETE", FOREIGN);
			for (const name of WANTED)
				if (!existing.includes(name)) await send(fetchImpl, "POST", name);
		});

		expect(
			stepFailureViolations(await runStepFailures(takesForeign)),
		).toContain(
			"deletes strangers [crash @1 x1, new-process retry]: owner-pool: expected 1, found 0",
		);
	});

	it.each([
		[
			"create at least two resources",
			subject(
				"one create",
				async (fetchImpl) => {
					await send(fetchImpl, "POST", "pool-a");
				},
				[FOREIGN, "pool-a"],
			),
		],
		[
			"without a failure: pool-b: expected 0, found 1",
			subject("wrong inventory", createsAll, [FOREIGN, "pool-a", "balancer"]),
		],
	])("refuses a subject that could not fail: %s", async (reason, invalid) => {
		await expect(runStepFailures(invalid)).rejects.toThrow(reason);
	});
});

async function createsAll(fetchImpl: typeof fetch): Promise<void> {
	for (const name of WANTED) await send(fetchImpl, "POST", name);
}
