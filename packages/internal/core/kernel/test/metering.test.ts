import { expect, it } from "vitest";
import { createUsageEvent, parseTenantId } from "../src/index.js";

it("keeps a producer's usage key and otherwise makes a distinct one", () => {
	const usage = {
		tenantId: parseTenantId("tenant-a"),
		eventType: "run.compute",
		resource: "run-1",
	} as const;
	expect(createUsageEvent({ ...usage, usageKey: "run-1:0" }).usageKey).toBe(
		"run-1:0",
	);
	expect(createUsageEvent(usage).usageKey).not.toBe(
		createUsageEvent(usage).usageKey,
	);
});
