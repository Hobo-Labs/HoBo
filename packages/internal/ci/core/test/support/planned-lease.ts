import { create } from "@bufbuild/protobuf";
import { canonicalBudgetPolicyJson, parseBudgetPolicy } from "@hobo/core";
import { HostingQuoteSchema } from "@hobo/economics-broker";
import { type Lease, LeaseSchema } from "../../src/_generated/ci_pb.js";
import { ciPayerId } from "../../src/provider-account.js";
import {
	ciFinancialPlanHash,
	ciRequestDigest,
	ciReservationId,
} from "../../src/shared-budget.js";

export const NOW = "2026-10-30T12:00:00Z";
export const UNTIL = "2026-10-31T00:00:00Z";

export function lease(
	tenantId = "tenant",
	budgetId = "shared",
	jobId = 1,
	limitMicros = 100,
): Lease {
	return create(LeaseSchema, {
		id: jobId === 1 ? "lease-a" : `lease-${jobId}`,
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
		reservedMinutes: 5,
		reservedPaidMicros: 60,
		priceMicrosPerMinute: 12,
		budgetTenantId: tenantId,
		budgetId,
		budgetPeriodId: "p1",
		budgetPolicyRevision: "v1",
		budgetPolicyDigest: canonicalBudgetPolicyJson(
			parseBudgetPolicy({
				schemaVersion: "hobo.budget-policy/v1",
				tenantId,
				budgetId,
				periodId: "p1",
				revision: "v1",
				workloads: ["ci"],
				currency: "USD",
				limitMicros,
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

export function quoteLease(row: Lease) {
	return create(HostingQuoteSchema, {
		quoteId: `quote:${ciReservationId(row)}`,
		yardId: `ci:${row.accountId}`,
		providerId: row.provider,
		ownerTenantId: row.budgetTenantId,
		currency: "USD",
		totalMicros: row.reservedPaidMicros,
		liabilityBoundMicros: row.reservedPaidMicros,
		observedAt: NOW,
		validUntil: UNTIL,
		components: [{ name: "ci", costMicros: row.reservedPaidMicros }],
		requestDigest: ciRequestDigest(row),
		financialPlanHash: ciFinancialPlanHash(row),
		providerAccounts: [
			{
				providerAccountId: ciPayerId(row),
				liabilityMicros: row.reservedPaidMicros,
			},
		],
	});
}
