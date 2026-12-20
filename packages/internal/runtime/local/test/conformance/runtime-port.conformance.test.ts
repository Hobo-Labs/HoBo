import {
	proveCheckoutDurability,
	RUNTIME_PORT_CONFORMANCE_VERSION,
	runRuntimePortDurabilitySuite,
} from "@hobo/testing-conformance/runtime-port";
import { describe, expect, it } from "vitest";
import {
	createBrokenFenceRuntimeBackend,
	createRuntimeLocalDurabilityBackend,
} from "./helpers.js";

describe("@hobo/runtime-local runtime-port conformance gate", () => {
	it("passes the full runtime-port durability suite", async () => {
		const report = await runRuntimePortDurabilitySuite(
			createRuntimeLocalDurabilityBackend,
		);

		expect(report.contract).toBe(RUNTIME_PORT_CONFORMANCE_VERSION);
		expect(report.backend).toBe("runtime-local");
		expect(report.status).toBe("pass");
		expect(report.failures).toEqual([]);
		expect(report.coverage.local).toEqual({
			status: "pass",
			passed: 5,
			failed: 0,
			total: 5,
		});
		expect(report.checks.map((check) => [check.checkId, check.status])).toEqual(
			[
				["eventStore.local.seq-conditional-append", "pass"],
				["eventStore.local.idempotency-key-dedup", "pass"],
				["queue.local.idempotency-key-dedup", "pass"],
				["actorHost.local.stale-fence-rejected", "pass"],
				["runtime.local.checkout-replay-equals-live", "pass"],
			],
		);
	});

	it("replays the same checkout final state from the event log", async () => {
		const proof = await proveCheckoutDurability(
			createRuntimeLocalDurabilityBackend(),
		);

		expect(proof.liveState).toEqual(proof.replayState);
		expect(proof.replayState).toEqual({
			runId: "checkout:run-1",
			status: "paid",
			reservedItems: ["sku-hobo-mug"],
			chargedCents: 4200,
			duplicateCharges: 0,
			timedOut: false,
		});
		expect(proof.queueEffects).toEqual(["charge:checkout:run-1"]);
		expect(proof.clockTrace.map((entry) => entry.type)).toEqual([
			"clock.started",
			"timer.scheduled",
			"clock.advanced",
			"timer.fired",
		]);
	});

	it("rejects a backend that accepts stale lease appends", async () => {
		const report = await runRuntimePortDurabilitySuite(
			createBrokenFenceRuntimeBackend,
		);

		expect(report.backend).toBe("runtime-local");
		expect(report.status).toBe("fail");
		expect(report.failures).toEqual([
			{
				checkId: "actorHost.local.stale-fence-rejected",
				message: "stale lease append was accepted",
			},
		]);
	});
});
