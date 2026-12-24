import { randomUUID } from "node:crypto";
import {
	createUsageEvent,
	parseTenantId,
	type UsageAttribution,
} from "@hobo/core";
import { Pool } from "pg";
import { afterEach, describe, expect, it } from "vitest";
import {
	BILLABLE_USAGE,
	type BillingProvider,
	createPostgresTenantBilling,
	type Invoice,
	type Plan,
	type TenantBilling,
} from "../src/index.js";

const URL = process.env.HOBO_TEST_POSTGRES_URL;
const pools: Pool[] = [];

afterEach(async () => {
	await Promise.all(pools.splice(0).map((pool) => pool.end()));
});

function openBilling(now = "2026-10-15T00:00:00Z"): TenantBilling {
	const pool = new Pool({ connectionString: URL, max: 4 });
	pools.push(pool);
	return createPostgresTenantBilling({ pool, now: () => now });
}

const FIXTURE_PLAN: Plan = {
	planId: "fixture-plan",
	revision: 1,
	currency: "USD",
	baseFeeMinor: 1000,
	discountBasisPoints: 1000,
	platformFeeBasisPoints: 500,
	meters: [
		{
			...BILLABLE_USAGE.compute,
			category: "Compute",
			includedQuantity: "100",
			unitPriceMinor: "0.5",
			limitQuantity: "1000",
		},
		{
			...BILLABLE_USAGE.storage,
			category: "Storage",
			includedQuantity: "0",
			unitPriceMinor: "2.5",
		},
	],
};

async function subscribed(
	billing: TenantBilling,
	plan: Plan = FIXTURE_PLAN,
	effectivePeriod = "2026-10",
) {
	const tenantId = parseTenantId(randomUUID());
	await billing.publishPlan(plan);
	await billing.subscribe({
		tenantId,
		planId: plan.planId,
		planRevision: plan.revision,
		effectivePeriod,
	});
	return tenantId;
}

function compute(
	tenantId: ReturnType<typeof parseTenantId>,
	quantity: number,
	extra: {
		usageKey?: string;
		timestamp?: string;
		admissionKey?: string;
		attribution?: UsageAttribution;
	} = {},
) {
	return createUsageEvent({
		tenantId,
		...BILLABLE_USAGE.compute,
		resource: "run-1",
		quantity,
		timestamp: "2026-10-10T00:00:00Z",
		...extra,
	});
}

function plannedCompute(
	tenantId: ReturnType<typeof parseTenantId>,
	admissionKey: string,
	quantity: number,
) {
	return {
		tenantId,
		admissionKey,
		at: "2026-10-15T00:00:00Z",
		usage: [{ ...BILLABLE_USAGE.compute, quantity }],
	};
}

function amounts(invoice: Invoice) {
	return invoice.lines.map((line) => [
		line.kind,
		line.occurrencePeriod,
		line.quantity,
		line.amountMinor,
	]);
}

describe.skipIf(!URL)("tenant billing on PostgreSQL", () => {
	it("counts a usage key once across restarts and refuses its reuse", async () => {
		const tenantId = await subscribed(openBilling());
		const event = compute(tenantId, 40, { usageKey: "run-1:0" });
		await Promise.all([openBilling().emit(event), openBilling().emit(event)]);
		await openBilling().emit(event);
		await expect(
			openBilling().emit({ ...event, resource: "run-2" }),
		).rejects.toMatchObject({ code: "usage-conflict" });
		expect(
			await openBilling().readUsage({ tenantId, periodId: "2026-10" }),
		).toEqual([{ ...BILLABLE_USAGE.compute, quantity: "40" }]);
	});

	it("groups usage by an attribution dimension", async () => {
		const billing = openBilling();
		const tenantId = await subscribed(billing);
		await billing.emit(
			compute(tenantId, 0.1, { attribution: { project: "api" } }),
		);
		await billing.emit(
			compute(tenantId, 0.2, { attribution: { project: "api" } }),
		);
		await billing.emit(
			compute(tenantId, 3, { attribution: { project: "web" } }),
		);
		const usage = await billing.readUsage({
			tenantId,
			periodId: "2026-10",
			groupBy: "project",
		});
		expect(usage.map((row) => [row.group, row.quantity])).toEqual([
			["api", "0.3"],
			["web", "3"],
		]);
	});

	it("invoices base fee, usage above the included quantity, discount and platform fee", async () => {
		const tenantId = await subscribed(openBilling());
		await openBilling().emit(compute(tenantId, 301));
		await expect(
			openBilling("2026-10-31T23:59:59Z").closePeriod({
				tenantId,
				periodId: "2026-10",
			}),
		).rejects.toMatchObject({ code: "period-open" });
		const closing = { tenantId, periodId: "2026-10" };
		const [first, second] = await Promise.all([
			openBilling("2026-11-01T00:00:00Z").closePeriod(closing),
			openBilling("2026-11-02T00:00:00Z").closePeriod(closing),
		]);
		expect(second).toEqual(first);
		expect(amounts(first)).toEqual([
			["base-fee", "2026-10", "1", 1000],
			["usage", "2026-10", "301", 101],
			["discount", "2026-10", "1", -110],
			["platform-fee", "2026-10", "1", 50],
		]);
		expect(first.totalMinor).toBe(1041);
		expect(JSON.stringify(first)).not.toContain("run-1");
	});

	it("bills late usage in the next period under the terms of its own period", async () => {
		const tenantId = await subscribed(openBilling());
		await openBilling().emit(compute(tenantId, 90));
		const december = openBilling("2026-12-01T00:00:00Z");
		await expect(
			december.closePeriod({ tenantId, periodId: "2026-11" }),
		).rejects.toMatchObject({ code: "earlier-period-open" });
		const october = await december.closePeriod({
			tenantId,
			periodId: "2026-10",
		});
		await december.emit(compute(tenantId, 30));
		const november = await december.closePeriod({
			tenantId,
			periodId: "2026-11",
		});
		expect(amounts(october)[1]).toEqual(["usage", "2026-10", "90", 0]);
		expect(amounts(november)).toEqual([
			["usage", "2026-10", "30", 10],
			["discount", "2026-10", "1", -1],
			["base-fee", "2026-11", "1", 1000],
			["discount", "2026-11", "1", -100],
			["platform-fee", "2026-11", "1", 45],
		]);
		expect(await december.listInvoices(tenantId)).toEqual([october, november]);
	});

	it("refuses unpriced usage until a revision adds its meter, even in a closed period", async () => {
		const tenantId = await subscribed(openBilling());
		const billing = openBilling("2026-12-01T00:00:00Z");
		await billing.closePeriod({ tenantId, periodId: "2026-10" });
		await billing.emit(
			createUsageEvent({
				tenantId,
				...BILLABLE_USAGE.egress,
				resource: "bucket-1",
				quantity: 1,
				timestamp: "2026-10-10T00:00:00Z",
			}),
		);
		const close = () => billing.closePeriod({ tenantId, periodId: "2026-11" });
		await expect(close()).rejects.toMatchObject({ code: "unpriced-usage" });
		expect(await billing.listInvoices(tenantId)).toHaveLength(1);
		const egress = {
			...BILLABLE_USAGE.egress,
			category: "Egress",
			includedQuantity: "0",
			unitPriceMinor: "7",
		};
		const [computeMeter, ...others] = FIXTURE_PLAN.meters;
		if (!computeMeter) throw new Error("fixture plan has no compute meter");
		const revise = async (revision: number, meters: Plan["meters"]) => {
			await billing.publishPlan({ ...FIXTURE_PLAN, revision, meters });
			await billing.subscribe({
				tenantId,
				planId: FIXTURE_PLAN.planId,
				planRevision: revision,
				effectivePeriod: "2026-10",
			});
		};
		await expect(
			revise(10, [{ ...computeMeter, unitPriceMinor: "9" }, ...others, egress]),
		).rejects.toMatchObject({ code: "period-closed" });
		await revise(11, [computeMeter, ...others, egress]);
		expect(amounts(await close())[0]).toEqual(["usage", "2026-10", "1", 7]);
	});

	it("leaves usage from a month without a plan off the invoice", async () => {
		const tenantId = await subscribed(openBilling());
		await openBilling().emit(
			compute(tenantId, 500, { timestamp: "2026-09-30T23:59:59Z" }),
		);
		const invoice = await openBilling("2026-11-01T00:00:00Z").closePeriod({
			tenantId,
			periodId: "2026-10",
		});
		expect(invoice.lines.every((line) => line.kind !== "usage")).toBe(true);
	});

	it("drops plan changes scheduled after the end of a subscription", async () => {
		const billing = openBilling();
		const tenantId = await subscribed(billing);
		await billing.publishPlan({ ...FIXTURE_PLAN, revision: 3 });
		await billing.subscribe({
			tenantId,
			planId: FIXTURE_PLAN.planId,
			planRevision: 3,
			effectivePeriod: "2026-12",
		});
		await billing.endSubscription({ tenantId, effectivePeriod: "2026-11" });
		expect(
			await billing.readPlanUsage({ tenantId, periodId: "2026-12" }),
		).toBeUndefined();
		await billing.subscribe({
			tenantId,
			planId: FIXTURE_PLAN.planId,
			planRevision: 3,
			effectivePeriod: "2026-12",
		});
		await billing.endSubscription({ tenantId, effectivePeriod: "2026-11" });
		expect(
			await billing.readPlanUsage({ tenantId, periodId: "2026-12" }),
		).toBeUndefined();
	});

	it("replays a held request at the limit and accepts an exact fraction", async () => {
		const billing = openBilling();
		const tenantId = await subscribed(billing);
		const request = plannedCompute(tenantId, "run:held", 900);
		await billing.admit(request);
		await billing.emit(compute(tenantId, 200));
		expect(await billing.admit(request)).toMatchObject({
			verdict: "allow",
			admission: "existing",
		});
		expect(await billing.release(request)).toBe(true);
		expect(await billing.release(request)).toBe(false);
		expect(
			await billing.admit(plannedCompute(tenantId, "run:part", 799.1)),
		).toMatchObject({ verdict: "allow" });
		expect(
			await billing.admit(plannedCompute(tenantId, "run:rest", 0.9)),
		).toMatchObject({ verdict: "allow" });
		expect(
			await billing.admit(plannedCompute(tenantId, "run:over", 0.1)),
		).toMatchObject({ verdict: "deny" });
	});

	it("reuses a released key only while its work metered nothing", async () => {
		const billing = openBilling();
		const tenantId = await subscribed(billing);
		const request = plannedCompute(tenantId, "run:retry", 900);
		expect(await billing.admit(request)).toMatchObject({
			admission: "created",
		});
		expect(await billing.admit(request)).toMatchObject({
			admission: "existing",
		});
		await billing.release(request);
		expect(await billing.admit(request)).toMatchObject({
			admission: "created",
		});
		expect(
			await billing.listHeldAdmissions({ tenantId, periodId: "2026-10" }),
		).toHaveLength(1);
		await billing.emit(compute(tenantId, 1, { admissionKey: "run:retry" }));
		await billing.release(request);
		await expect(billing.admit(request)).rejects.toMatchObject({
			code: "admission-released",
		});
	});

	it("changes a plan only from a period that has not started", async () => {
		const billing = openBilling();
		const tenantId = await subscribed(billing);
		const next = { ...FIXTURE_PLAN, revision: 2, baseFeeMinor: 2000 };
		await billing.publishPlan(next);
		await expect(
			billing.publishPlan({ ...next, baseFeeMinor: 1 }),
		).rejects.toMatchObject({ code: "plan-conflict" });
		const change = { tenantId, planId: next.planId, planRevision: 2 };
		await expect(
			billing.subscribe({ ...change, effectivePeriod: "2026-10" }),
		).rejects.toMatchObject({ code: "period-started" });
		await billing.subscribe({ ...change, effectivePeriod: "2026-11" });
		await billing.endSubscription({ tenantId, effectivePeriod: "2026-12" });
		const revisions = await Promise.all(
			["2026-10", "2026-11", "2026-12"].map((periodId) =>
				billing.readPlanUsage({ tenantId, periodId }),
			),
		);
		expect(revisions.map((usage) => usage?.planRevision)).toEqual([
			1,
			2,
			undefined,
		]);
	});

	it("admits racing work exactly up to the plan limit", async () => {
		const tenantId = await subscribed(openBilling());
		const authorities = [openBilling(), openBilling()];
		const decisions = await Promise.all(
			Array.from({ length: 8 }, (_, index) =>
				authorities[index % 2]?.admit(
					plannedCompute(tenantId, `run:${index}`, 300),
				),
			),
		);
		expect(
			decisions.filter((decision) => decision?.verdict === "allow"),
		).toHaveLength(3);
		expect(
			decisions.filter(
				(decision) =>
					decision?.verdict === "deny" &&
					decision.code === "plan.limit-exceeded",
			),
		).toHaveLength(5);
	});

	it("draws metered usage from its admission and frees the rest on release", async () => {
		const billing = openBilling();
		const tenantId = await subscribed(billing);
		const request = plannedCompute(tenantId, "run:a", 900);
		expect((await billing.admit(request)).verdict).toBe("allow");
		expect((await billing.admit(request)).verdict).toBe("allow");
		await billing.emit(compute(tenantId, 600, { admissionKey: "run:a" }));
		const during = await billing.readPlanUsage({
			tenantId,
			periodId: "2026-10",
		});
		expect(during?.meters[0]).toMatchObject({
			usedQuantity: "600",
			reservedQuantity: "300",
		});
		expect((await billing.admit(request)).verdict).toBe("allow");
		expect(
			await billing.listHeldAdmissions({ tenantId, periodId: "2026-10" }),
		).toEqual([
			{
				admissionKey: "run:a",
				planId: FIXTURE_PLAN.planId,
				planRevision: 1,
				admittedAt: "2026-10-15T00:00:00Z",
			},
		]);
		const next = plannedCompute(tenantId, "run:b", 200);
		expect((await billing.admit(next)).verdict).toBe("deny");
		await billing.release(request);
		expect((await billing.admit(next)).verdict).toBe("allow");
		await expect(billing.admit(request)).rejects.toMatchObject({
			code: "admission-released",
		});
	});

	it("denies work without a plan or outside the plan", async () => {
		const billing = openBilling();
		const stranger = parseTenantId(randomUUID());
		expect(await billing.admit(plannedCompute(stranger, "a", 1))).toMatchObject(
			{ verdict: "deny", code: "plan.missing" },
		);
		const tenantId = await subscribed(billing);
		expect(
			await billing.admit({
				...plannedCompute(tenantId, "a", 1),
				usage: [{ ...BILLABLE_USAGE.egress, quantity: 1 }],
			}),
		).toMatchObject({ verdict: "deny", code: "plan.not-included" });
	});

	it("records the charge before asking the provider and resumes it after a lost reply", async () => {
		const tenantId = await subscribed(openBilling());
		const billing = openBilling("2026-11-01T00:00:00Z");
		const invoice = await billing.closePeriod({
			tenantId,
			periodId: "2026-10",
		});
		const replies: Array<() => ReturnType<BillingProvider["charge"]>> = [
			async () => {
				throw new Error("reply lost");
			},
			async () => ({ status: "pending", externalId: "pi_fixture" }),
			async () => ({ status: "paid", externalId: "pi_fixture" }),
		];
		const charged: string[] = [];
		const provider: BillingProvider = {
			providerId: "fixture",
			async charge({ invoiceId }) {
				charged.push(invoiceId);
				const reply = replies.shift();
				if (!reply) throw new Error("charged after payment");
				return reply();
			},
		};
		const charge = () =>
			openBilling().chargeInvoice(invoice.invoiceId, provider);
		await expect(charge()).rejects.toThrow("reply lost");
		await expect(
			billing.chargeInvoice(invoice.invoiceId, {
				...provider,
				providerId: "other",
			}),
		).rejects.toMatchObject({ code: "provider-conflict" });
		expect((await charge()).status).toBe("pending");
		expect((await charge()).status).toBe("paid");
		expect(await charge()).toMatchObject({
			status: "paid",
			externalId: "pi_fixture",
		});
		expect(charged).toEqual(Array(3).fill(invoice.invoiceId));
	});

	it("keeps a newer charge status when an older reply arrives late", async () => {
		const tenantId = await subscribed(openBilling());
		const billing = openBilling("2026-11-01T00:00:00Z");
		const { invoiceId } = await billing.closePeriod({
			tenantId,
			periodId: "2026-10",
		});
		const slow = Promise.withResolvers<void>();
		const asked = Promise.withResolvers<void>();
		const older = billing.chargeInvoice(invoiceId, {
			providerId: "fixture",
			async charge() {
				asked.resolve();
				await slow.promise;
				return { status: "failed", failureCode: "card_declined" };
			},
		});
		await asked.promise;
		await billing.chargeInvoice(invoiceId, {
			providerId: "fixture",
			charge: async () => ({ status: "pending", externalId: "pi_fixture" }),
		});
		slow.resolve();
		expect((await older).status).toBe("pending");
	});

	it("skips the provider for an empty invoice", async () => {
		const free = {
			...FIXTURE_PLAN,
			planId: "fixture-free",
			baseFeeMinor: 0,
		};
		const tenantId = await subscribed(openBilling(), free);
		const billing = openBilling("2026-11-01T00:00:00Z");
		const { invoiceId } = await billing.closePeriod({
			tenantId,
			periodId: "2026-10",
		});
		const charge = await billing.chargeInvoice(invoiceId, {
			providerId: "fixture",
			charge: () => Promise.reject(new Error("must not be called")),
		});
		expect(charge.status).toBe("skipped");
	});

	it("expects provider costs from usage and lists usage without a cost", async () => {
		const billing = openBilling();
		const tenantId = await subscribed(billing);
		await billing.emit(compute(tenantId, 10));
		await billing.emit(
			createUsageEvent({
				tenantId,
				...BILLABLE_USAGE.storage,
				resource: "volume-1",
				quantity: 2,
				timestamp: "2026-10-10T00:00:00Z",
			}),
		);
		expect(
			await billing.expectProviderCosts({
				periodId: "2026-10",
				tenantId,
				costBook: {
					currency: "USD",
					rates: [
						{
							...BILLABLE_USAGE.compute,
							resource: "vm-fixture",
							unitCostMinor: "0.25",
						},
					],
				},
			}),
		).toEqual({
			currency: "USD",
			estimated: [{ resource: "vm-fixture", minorUnits: 3 }],
			uncosted: [BILLABLE_USAGE.storage],
		});
	});

	it("reports an unreachable database as unavailable", async () => {
		const pool = new Pool({
			connectionString: "postgres://postgres@127.0.0.1:1/postgres",
		});
		pools.push(pool);
		await expect(
			createPostgresTenantBilling({ pool }).listInvoices("tenant"),
		).rejects.toMatchObject({ code: "unavailable" });
	});
});
