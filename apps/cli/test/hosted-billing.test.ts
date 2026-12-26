import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import {
	ciFinancialPlanHash,
	ciPayerId,
	ciRequestDigest,
	ciReservationId,
	createCiAsyncSharedBudgetHooks,
	type Lease,
	LeaseSchema,
} from "@hobo/ci-core";
import type { SharedHostingBudgetAuthority } from "@hobo/control-plane";
import {
	canonicalBudgetPolicyJson,
	createUsageEvent,
	type PlanAdmissionDecision,
	parseBudgetPolicy,
	parseTenantId,
} from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import {
	BILLABLE_USAGE,
	BillingDeniedError,
	type BillingProvider,
	createPostgresTenantBilling,
	type Invoice,
} from "@hobo/economics-billing";
import {
	BudgetLedgerSnapshotSchema,
	createPostgresBudgetAdmissionAuthority,
	HostingQuoteSchema,
} from "@hobo/economics-broker";
import { Pool } from "pg";
import { afterAll, expect, it } from "vitest";
import { type BillingHost, billingCommand } from "../src/billing-operations.js";
import {
	hostedCiPlan,
	planBoundHostingAuthority,
} from "../src/hosted-billing.js";
import { releaseStore } from "./helpers/release-store.js";

const connectionString = process.env.HOBO_TEST_POSTGRES_URL;
const pools: Pool[] = [];
afterAll(async () => {
	await Promise.all(pools.map((pool) => pool.end()));
});

const NOW = "2026-10-30T12:00:00.000Z";
const UNTIL = "2026-10-31T00:00:00.000Z";
const COMMITMENT_HASH = `sha256:${"a".repeat(64)}`;

function hostingAuthority(): SharedHostingBudgetAuthority {
	const rows = new Map<string, "held" | "settled">();
	return {
		persistence: "durable-cas",
		async reserve({ reservationId }) {
			if (reservationId.endsWith("over-budget"))
				return { ok: false, reason: "budget exhausted" };
			rows.set(reservationId, "held");
			return { ok: true, reservationId };
		},
		async lookup({ reservationId }) {
			return {
				status: rows.get(reservationId) ?? "missing",
				reservedMicros: 0,
			};
		},
		claimExecution: async () => ({ ok: true }),
		uncertain: async () => undefined,
		async settle({ reservationId }) {
			rows.set(reservationId, "settled");
			return { ok: true };
		},
	};
}

function job(tenantId: string, budgetId: string, jobId: number): Lease {
	return create(LeaseSchema, {
		id: `lease-${jobId}`,
		accountId: "ci-account",
		offerId: "offer",
		provider: "github",
		providerAccountId: "native:account",
		runsOn: "ubuntu-24.04",
		jobId,
		originalRunId: 10,
		runAttempt: 1,
		repositoryId: 2,
		installationId: 3,
		repository: "org/repo",
		state: "reserved",
		reservedMinutes: 10,
		reservedPaidMicros: 10,
		priceMicrosPerMinute: 1,
		budgetTenantId: tenantId,
		budgetId,
		budgetPeriodId: "p1",
		budgetPolicyRevision: "r1",
		budgetPolicyDigest: canonicalBudgetPolicyJson(
			parseBudgetPolicy({
				schemaVersion: "hobo.budget-policy/v1",
				tenantId,
				budgetId,
				periodId: "p1",
				revision: "r1",
				workloads: ["ci"],
				currency: "USD",
				limitMicros: 1000,
				objective: "min-cost",
				enforcement: "conservative",
				periodKind: "manual",
				constraints: [],
			}),
		),
		budgetAdmissionAttempt: 1,
		createdAt: NOW,
	});
}

function quoteLease(row: Lease) {
	const liability = row.reservedPaidMicros;
	return create(HostingQuoteSchema, {
		quoteId: `quote:${ciReservationId(row)}`,
		yardId: `ci:${row.accountId}`,
		providerId: row.provider,
		ownerTenantId: row.budgetTenantId,
		currency: "USD",
		totalMicros: liability,
		liabilityBoundMicros: liability,
		observedAt: NOW,
		validUntil: UNTIL,
		components: [{ name: "ci", costMicros: liability }],
		requestDigest: ciRequestDigest(row),
		financialPlanHash: ciFinancialPlanHash(row),
		providerAccounts: [
			{ providerAccountId: ciPayerId(row), liabilityMicros: liability },
		],
	});
}

async function hosted() {
	const tenantId = `tenant-${randomUUID()}`;
	const budgetId = randomUUID();
	const clock = { now: NOW };
	const pool = new Pool({ connectionString, max: 4 });
	pools.push(pool);
	const billing = createPostgresTenantBilling({ pool, now: () => clock.now });
	const invoices: Invoice[] = [];
	const provider: BillingProvider = {
		providerId: "payment-fixture",
		async charge(invoice) {
			invoices.push(invoice);
			return { status: "paid", externalId: `pay-${invoice.invoiceId}` };
		},
	};
	const host: BillingHost = {
		billing,
		provider: async () => provider,
		close: async () => undefined,
	};
	const nowMs = () => Date.parse(clock.now);
	const releases = releaseStore();
	const budget = createPostgresBudgetAdmissionAuthority({
		pool,
		now: () => clock.now,
		snapshot: create(BudgetLedgerSnapshotSchema, {
			identity: { tenantId, budgetId, periodId: "p1", policyRevision: "r1" },
			limitMicros: 1000,
			observedAt: NOW,
			validUntil: UNTIL,
			providerAccounts: [
				{ providerAccountId: "github:native:account", limitMicros: 1000 },
			],
		}),
	});
	await budget.initialize();
	return {
		tenantId,
		budgetId,
		clock,
		billing,
		invoices,
		hosting: planBoundHostingAuthority(hostingAuthority(), { billing, nowMs }),
		ci: createCiAsyncSharedBudgetHooks({
			authority: budget,
			quoteLease,
			now: () => clock.now,
			verifyFinalUsage: () => true,
			plan: hostedCiPlan(billing),
		}),
		run: (request: JsonObject) =>
			billingCommand({
				request,
				cwd: "/",
				env: {},
				releases,
				open: async () => host,
				nowMs,
			}),
	};
}

async function subscribed() {
	const fixture = await hosted();
	const planId = `fixture-${randomUUID()}`;
	const meter = (
		usage: { readonly eventType: string; readonly unit: string },
		category: string,
		unitPriceMinor: string,
		limitQuantity: string,
	) => ({
		eventType: usage.eventType,
		unit: usage.unit,
		category,
		includedQuantity: "0",
		unitPriceMinor,
		limitQuantity,
	});
	for (const request of [
		{
			action: "publish-plan",
			plan: {
				planId,
				revision: 1,
				currency: "USD",
				baseFeeMinor: 1000,
				discountBasisPoints: 1000,
				platformFeeBasisPoints: 500,
				meters: [
					meter(BILLABLE_USAGE.deployment, "Deployments", "50", "2"),
					meter(BILLABLE_USAGE.compute, "Compute", "0.5", "1000"),
					meter(BILLABLE_USAGE.storage, "Storage", "20", "100"),
				],
			},
		},
		{
			action: "subscribe",
			subscription: {
				tenantId: fixture.tenantId,
				planId,
				planRevision: 1,
				effectivePeriod: "2026-10",
			},
		},
	])
		expect(await fixture.run(request)).toMatchObject({ ok: true });
	return fixture;
}

function deployment(tenantId: string, name: string) {
	return {
		reservationId: `hosting:${tenantId}:${name}`,
		planHash: COMMITMENT_HASH,
		commitment: { tenantId, commitmentHash: COMMITMENT_HASH },
	} as Parameters<SharedHostingBudgetAuthority["reserve"]>[0];
}

function settlement(tenantId: string, name: string) {
	return {
		reservationId: `hosting:${tenantId}:${name}`,
		tenantId,
		commitmentHash: COMMITMENT_HASH,
		settledMicros: 0,
		evidenceRef: "usage",
		sourceStoppedEvidenceRef: "stopped",
	};
}

it.skipIf(!connectionString)(
	"meters a hosted tenant, limits it by plan, invoices it and reconciles provider charges",
	async () => {
		const { tenantId, budgetId, clock, billing, invoices, hosting, ci, run } =
			await subscribed();

		expect(await hosting.reserve(deployment(tenantId, "web"))).toMatchObject({
			ok: true,
		});
		expect(await hosting.reserve(deployment(tenantId, "over-budget"))).toEqual({
			ok: false,
			reason: "budget exhausted",
		});
		expect(await hosting.reserve(deployment(tenantId, "over-budget"))).toEqual({
			ok: false,
			reason: "budget exhausted",
		});
		expect(await hosting.reserve(deployment(tenantId, "api"))).toMatchObject({
			ok: true,
		});
		expect(await hosting.reserve(deployment(tenantId, "third"))).toMatchObject({
			ok: false,
			reason: expect.stringContaining("plan.limit-exceeded"),
		});
		await hosting.settle(settlement(tenantId, "web"));
		clock.now = "2026-10-30T12:00:01.000Z";
		await hosting.settle(settlement(tenantId, "web"));
		await hosting.settle(settlement(tenantId, "api"));

		const first = job(tenantId, budgetId, 1);
		await ci.reserve(first);
		await expect(ci.reserve(job(tenantId, budgetId, 2))).rejects.toMatchObject({
			code: "policy.denied",
			message: expect.stringContaining("plan.limit-exceeded"),
		});
		await ci.claim(first);
		Object.assign(first, {
			billedMinutes: 5,
			paidMicros: 5,
			usageCompletedAt: "2026-10-30T12:05:00.000Z",
		});
		await ci.settle(first, {
			usageEvidenceRef: "native:usage",
			sourceStoppedEvidenceRef: "native:stopped",
			providerAccounts: [
				{
					$typeName: "hobo.broker.ProviderAccountExposure",
					providerAccountId: "github:native:account",
					liabilityMicros: 5,
				},
			],
		} as Parameters<typeof ci.settle>[1]);
		await billing.emit(
			createUsageEvent({
				...BILLABLE_USAGE.storage,
				tenantId: parseTenantId(tenantId),
				resource: "database",
				quantity: 2.5,
				timestamp: "2026-10-30T12:00:00Z",
				usageKey: "storage:2026-10",
			}),
		);

		expect(
			await run({ action: "release", tenantId, admissionKey: "mistyped" }),
		).toMatchObject({ ok: false, status: "admission-not-held" });
		const period = { tenantId, periodId: "2026-10" };
		clock.now = "2026-11-01T00:00:00.000Z";
		const closed = await run({ action: "close", period });
		expect(closed).toMatchObject({
			ok: true,
			data: { result: { totalMinor: 1229 } },
		});
		expect(await run({ action: "close", period })).toEqual(closed);

		const [invoice] = await billing.listInvoices(tenantId);
		const charge = { action: "charge", invoiceId: invoice?.invoiceId ?? "" };
		expect(await run(charge)).toMatchObject({
			ok: true,
			data: { result: { status: "paid" } },
		});
		await run(charge);
		expect(invoices).toEqual([invoice]);

		const reconcile = (compute: number) =>
			run({
				action: "reconcile",
				...period,
				observedThrough: clock.now,
				costBook: {
					currency: "USD",
					rates: [
						{
							...BILLABLE_USAGE.compute,
							resource: "github",
							unitCostMinor: "0.2",
						},
						{
							...BILLABLE_USAGE.storage,
							resource: "neon",
							unitCostMinor: "10",
						},
						{
							...BILLABLE_USAGE.deployment,
							resource: "vercel",
							unitCostMinor: "0",
						},
					],
				},
				charges: [
					{ resource: "github", minorUnits: compute, currency: "USD" },
					{ resource: "neon", minorUnits: 25, currency: "USD" },
					{ resource: "vercel", minorUnits: 0, currency: "USD" },
				],
			});
		expect(await reconcile(60)).toMatchObject({
			data: { result: { status: "reconciled", uncosted: [] } },
		});
		expect(await reconcile(90)).toMatchObject({
			data: {
				result: {
					status: "over",
					findings: [
						{ kind: "variance", resource: "github", varianceMinorUnits: 30 },
					],
				},
			},
		});
	},
);

function bounded(admit?: () => Promise<PlanAdmissionDecision>) {
	const calls: string[] = [];
	const hosting = planBoundHostingAuthority(hostingAuthority(), {
		nowMs: () => Date.parse(NOW),
		billing: {
			async admit({ admissionKey }) {
				calls.push(`admit ${admissionKey}`);
				return (
					admit?.() ?? {
						verdict: "allow",
						planId: "fixture",
						planRevision: 1,
						admission: "created",
					}
				);
			},
			async emit({ usageKey }) {
				calls.push(`emit ${usageKey}`);
			},
			async release({ admissionKey }) {
				calls.push(`release ${admissionKey}`);
				return true;
			},
		},
	});
	return { hosting, calls };
}

it("neither limits nor bills a teardown", async () => {
	const { hosting, calls } = bounded();
	expect(
		await hosting.reserve({
			...deployment("acme", "down"),
			intent: "decommission",
		}),
	).toMatchObject({ ok: true });
	await hosting.settle({
		...settlement("acme", "down"),
		outcome: "decommissioned",
	});
	expect(calls).toEqual([]);
});

it("frees the plan reservation of a restored deployment without billing it", async () => {
	const { hosting, calls } = bounded();
	await hosting.reserve(deployment("acme", "web"));
	await hosting.settle({ ...settlement("acme", "web"), outcome: "restored" });
	expect(calls).toEqual([
		"admit hosting%3Aacme%3Aweb",
		"release hosting%3Aacme%3Aweb",
	]);
});

it("does not ask the plan again for a held reservation", async () => {
	const { hosting, calls } = bounded();
	await hosting.reserve(deployment("acme", "web"));
	await hosting.reserve(deployment("acme", "web"));
	expect(calls).toEqual(["admit hosting%3Aacme%3Aweb"]);
});

it("releases only an admission this call created", async () => {
	const { hosting, calls } = bounded(async () => ({
		verdict: "allow",
		planId: "fixture",
		planRevision: 1,
		admission: "existing",
	}));
	expect(
		await hosting.reserve(deployment("Acme Corp", "over-budget")),
	).toMatchObject({ ok: false });
	expect(calls).toEqual(["admit hosting%3AAcme%20Corp%3Aover-budget"]);
});

it("reports a refused admission key as a refusal", async () => {
	const { hosting } = bounded(() =>
		Promise.reject(new BillingDeniedError("admission-released", "finished")),
	);
	expect(await hosting.reserve(deployment("acme", "web"))).toEqual({
		ok: false,
		reason: "admission-released: finished",
	});
});

it.each([
	{ action: "charge" },
	{ action: "publish-plan", plan: { planId: "p", currency: "usd" } },
	{ action: "invoices", tenantId: " " },
])(
	"refuses malformed request $action before it opens the store",
	async (request) => {
		let opened = false;
		const result = await billingCommand({
			request,
			cwd: "/",
			env: {},
			releases: releaseStore(),
			async open() {
				opened = true;
				return undefined;
			},
		});
		expect(result).toMatchObject({ ok: false, code: "HOBO_BILLING_INVALID" });
		expect(opened).toBe(false);
	},
);

it("asks for an owner store session when there is none", async () => {
	expect(
		await billingCommand({
			request: { action: "invoices", tenantId: "acme" },
			cwd: "/",
			env: {},
			releases: releaseStore(),
			open: async () => undefined,
		}),
	).toMatchObject({ ok: false, code: "HOBO_BILLING_SIGN_IN" });
});
