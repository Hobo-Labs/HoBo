import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { reconcileCost } from "@hobo/control-plane";
import {
	BILLABLE_USAGE,
	createPostgresTenantBilling,
} from "@hobo/economics-billing";
import {
	BudgetLedgerSnapshotSchema,
	createPostgresBudgetAdmissionAuthority,
} from "@hobo/economics-broker";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { createCiAsyncSharedBudgetHooks } from "../src/shared-budget.js";
import { lease, NOW, quoteLease, UNTIL } from "./support/planned-lease.js";

const connectionString = process.env.HOBO_TEST_POSTGRES_URL;

it.skipIf(!connectionString)(
	"meters a tenant's CI, limits it by plan, invoices it and reconciles the provider's charge",
	async () => {
		await using cleanup = new AsyncDisposableStack();
		const pool = new Pool({ connectionString, max: 4 });
		cleanup.defer(() => pool.end());
		const tenantId = `tenant-${randomUUID()}`;
		const budgetId = randomUUID();
		const planId = `fixture-${randomUUID()}`;
		let now = NOW;
		const billing = createPostgresTenantBilling({ pool, now: () => now });
		await billing.initialize();
		await billing.publishPlan({
			planId,
			revision: 1,
			currency: "USD",
			baseFeeMinor: 0,
			discountBasisPoints: 0,
			platformFeeBasisPoints: 1000,
			meters: [
				{
					...BILLABLE_USAGE.compute,
					category: "CI compute",
					includedQuantity: "60",
					unitPriceMinor: "0.5",
					limitQuantity: "400",
				},
			],
		});
		await billing.subscribe({
			tenantId,
			planId,
			planRevision: 1,
			effectivePeriod: "2026-10",
		});
		const authority = createPostgresBudgetAdmissionAuthority({
			pool,
			now: () => now,
			snapshot: create(BudgetLedgerSnapshotSchema, {
				identity: { tenantId, budgetId, periodId: "p1", policyRevision: "v1" },
				limitMicros: 1000,
				observedAt: NOW,
				validUntil: UNTIL,
				providerAccounts: [
					{ providerAccountId: "github:native:account", limitMicros: 1000 },
				],
			}),
		});
		await authority.initialize();
		const hooks = createCiAsyncSharedBudgetHooks({
			authority,
			quoteLease,
			now: () => now,
			verifyFinalUsage: () => true,
			plan: { admission: billing, metering: billing },
		});

		const admitted = lease(tenantId, budgetId, 1, 1000);
		await hooks.reserve(admitted);
		await expect(
			hooks.reserve(lease(tenantId, budgetId, 2, 1000)),
		).rejects.toMatchObject({
			code: "policy.denied",
			message: expect.stringContaining("plan.limit-exceeded"),
		});
		await hooks.claim(admitted);
		Object.assign(admitted, {
			billedMinutes: 3,
			paidMicros: 36,
			usageCompletedAt: "2026-10-30T12:03:00Z",
		});
		const settle = () =>
			hooks.settle(admitted, {
				usageEvidenceRef: "native:usage",
				sourceStoppedEvidenceRef: "native:stopped",
				providerAccounts: [
					{ providerAccountId: "github:native:account", liabilityMicros: 36 },
				],
			});
		await settle();
		await settle();

		now = "2026-11-01T00:00:00Z";
		const period = { tenantId, periodId: "2026-10" };
		const invoice = await billing.closePeriod(period);
		expect(
			invoice.lines.map((line) => [line.kind, line.quantity, line.amountMinor]),
		).toEqual([
			["usage", "180", 60],
			["platform-fee", "1", 6],
		]);
		const expected = await billing.expectProviderCosts({
			...period,
			costBook: {
				currency: "USD",
				rates: [
					{
						...BILLABLE_USAGE.compute,
						resource: "github",
						unitCostMinor: "0.2",
					},
				],
			},
		});
		const month = Date.UTC(2026, 10) - Date.UTC(2026, 9);
		const reconcile = (minorUnits: number) =>
			reconcileCost({
				deploymentId: tenantId,
				currency: expected.currency,
				estimatePeriodMs: month,
				observedWindowMs: month,
				estimated: expected.estimated,
				actual: [{ resource: "github", minorUnits }],
			}).status;
		expect(reconcile(36)).toBe("reconciled");
		expect(reconcile(40)).toBe("over");
	},
);
