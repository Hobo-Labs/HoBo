import { createHash } from "node:crypto";
import type { CiTenantPlan } from "@hobo/ci-core";
import {
	type CostReconciliationReport,
	type EstimatedCost,
	reconcileCost,
	type SharedHostingBudgetAuthority,
} from "@hobo/control-plane";
import { createUsageEvent, type PlannedUsage, parseTenantId } from "@hobo/core";
import {
	BILLABLE_USAGE,
	BillingDeniedError,
	type ProviderCostBook,
	type TenantBilling,
} from "@hobo/economics-billing";

export interface HostedBillingOptions {
	readonly billing: TenantBilling;
	readonly nowMs: () => number;
}

const DEPLOYMENT: PlannedUsage = { ...BILLABLE_USAGE.deployment, quantity: 1 };

function admissionOf(tenantId: string, reservationId: string) {
	const encoded = encodeURIComponent(reservationId);
	return {
		tenantId: parseTenantId(tenantId),
		admissionKey:
			encoded.length <= 200
				? encoded
				: `hosting:${createHash("sha256").update(reservationId).digest("hex")}`,
	};
}

export function planBoundHostingAuthority(
	authority: SharedHostingBudgetAuthority,
	{
		billing,
		nowMs,
	}: {
		readonly billing: Pick<TenantBilling, "admit" | "emit" | "release">;
		readonly nowMs: () => number;
	},
): SharedHostingBudgetAuthority {
	const at = () => new Date(nowMs()).toISOString();
	return {
		...authority,
		async reserve(request) {
			const { tenantId, commitmentHash } = request.commitment;
			if (request.intent === "decommission") return authority.reserve(request);
			const identity = {
				reservationId: request.reservationId,
				tenantId,
				commitmentHash,
			};
			try {
				if ((await authority.lookup(identity)).status !== "missing")
					return await authority.reserve(request);
				const reference = admissionOf(tenantId, request.reservationId);
				const decision = await billing.admit({
					...reference,
					at: at(),
					usage: [DEPLOYMENT],
				});
				if (decision.verdict === "deny")
					return { ok: false, reason: `${decision.code}: ${decision.reason}` };
				const reserved = await authority.reserve(request);
				if (reserved.ok || decision.admission !== "created") return reserved;
				const held = await authority.lookup(identity);
				if (held.status === "missing") await billing.release(reference);
				return reserved;
			} catch (error) {
				if (error instanceof BillingDeniedError)
					return { ok: false, reason: `${error.code}: ${error.message}` };
				return {
					ok: false,
					reason: error instanceof Error ? error.message : "billing failed",
				};
			}
		},
		async settle(request) {
			const reference = admissionOf(request.tenantId, request.reservationId);
			const settled = await authority.settle(request);
			if (!settled.ok || request.outcome === "decommissioned") return settled;
			if (request.outcome === "restored") {
				await billing.release(reference);
				return settled;
			}
			try {
				await billing.emit(
					createUsageEvent({
						...DEPLOYMENT,
						...reference,
						usageKey: reference.admissionKey,
						resource: "hosting",
						timestamp: at(),
					}),
				);
			} catch (error) {
				if (
					!(error instanceof BillingDeniedError) ||
					error.code !== "usage-conflict"
				)
					throw error;
			}
			await billing.release(reference);
			return settled;
		},
	};
}

export function hostedCiPlan(billing: TenantBilling): CiTenantPlan {
	return { admission: billing, metering: billing };
}

export interface ProviderCharge {
	readonly resource: string;
	readonly minorUnits: number;
	readonly currency: string;
}

export interface ProviderCostReconciliation extends CostReconciliationReport {
	readonly uncosted: readonly {
		readonly eventType: string;
		readonly unit: string;
	}[];
	readonly unexpected: readonly string[];
}

function unexpectedCharges(
	estimated: readonly EstimatedCost[],
	charges: readonly ProviderCharge[],
	currency: string,
	toleranceBasisPoints: number,
): string[] {
	const sum = (lines: readonly EstimatedCost[], resource: string) =>
		lines
			.filter((line) => line.resource === resource)
			.reduce((total, { minorUnits }) => total + minorUnits, 0);
	const foreign = charges
		.filter((charge) => charge.currency !== currency && charge.minorUnits > 0)
		.map(
			({ resource, minorUnits, currency: charged }) =>
				`${resource} charged ${minorUnits} ${charged}, but costs are approved in ${currency}`,
		);
	const local = charges.filter((charge) => charge.currency === currency);
	const excess = [...new Set(local.map(({ resource }) => resource))].flatMap(
		(resource) => {
			const approved = sum(estimated, resource);
			const charged = sum(local, resource);
			return charged > approved + (approved * toleranceBasisPoints) / 10_000
				? [`${resource} charged ${charged} ${currency}, expected ${approved}`]
				: [];
		},
	);
	return [...foreign, ...excess];
}

export async function reconcileProviderCharges(
	{ billing, nowMs }: HostedBillingOptions,
	input: {
		readonly periodId: string;
		readonly tenantId?: string | undefined;
		readonly costBook: ProviderCostBook;
		readonly charges: readonly ProviderCharge[];
		readonly observedThrough: string;
		readonly toleranceBasisPoints?: number | undefined;
	},
): Promise<ProviderCostReconciliation> {
	const expected = await billing.expectProviderCosts({
		periodId: input.periodId,
		costBook: input.costBook,
		...(input.tenantId === undefined
			? undefined
			: { tenantId: input.tenantId }),
	});
	const [year = 0, month = 0] = input.periodId.split("-").map(Number);
	const start = Date.UTC(year, month - 1);
	const end = Date.UTC(year, month);
	const observed = Math.min(Date.parse(input.observedThrough), nowMs());
	if (!Number.isFinite(observed))
		throw new Error("provider charges need a valid observation time");
	const report = reconcileCost({
		deploymentId: `billing:${input.tenantId ?? "all-tenants"}:${input.periodId}`,
		currency: expected.currency,
		estimatePeriodMs: end - start,
		observedWindowMs: Math.max(0, observed - start),
		estimated: expected.estimated,
		actual: input.charges,
		...(input.toleranceBasisPoints === undefined
			? undefined
			: { toleranceBasisPoints: input.toleranceBasisPoints }),
	});
	return {
		...report,
		uncosted: expected.uncosted,
		unexpected: unexpectedCharges(
			expected.estimated,
			input.charges,
			expected.currency,
			input.toleranceBasisPoints ?? 0,
		),
	};
}
