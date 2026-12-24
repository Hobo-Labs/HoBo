import type { BillableUsage } from "./_generated/cue/billing/types.js";

export const BILLABLE_USAGE = {
	deployment: { eventType: "deployment.apply", unit: "count" },
	compute: { eventType: "run.compute", unit: "second" },
	storage: { eventType: "resource.storage", unit: "gb-month" },
	egress: { eventType: "resource.egress", unit: "gb" },
} as const satisfies Readonly<Record<string, BillableUsage>>;
