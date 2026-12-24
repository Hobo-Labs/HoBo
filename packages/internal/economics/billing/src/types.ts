import type { MeteringSink, PlanAdmission } from "@hobo/core";
import type {
	BillingDimension,
	HeldAdmission,
	Invoice,
	InvoiceCharge,
	Plan,
	PlanMeter,
	ProviderCostBook,
	Subscription,
	SubscriptionEnd,
	TenantPeriod,
} from "./_generated/cue/billing/types.js";

export type {
	BillableUsage,
	BillingAttribution,
	BillingDimension,
	HeldAdmission,
	Invoice,
	InvoiceCharge,
	InvoiceLine,
	Plan,
	PlanMeter,
	ProviderCostBook,
	ProviderCostRate,
	Subscription,
	SubscriptionEnd,
	TenantPeriod,
	UsageRecord,
} from "./_generated/cue/billing/types.js";

export type ProviderChargeResult =
	| { readonly status: "pending" | "paid"; readonly externalId: string }
	| {
			readonly status: "failed";
			readonly externalId?: string;
			readonly failureCode?: string;
	  };

export interface BillingProvider {
	readonly providerId: string;
	charge(invoice: Invoice): Promise<ProviderChargeResult>;
}

export interface UsageTotal {
	readonly eventType: string;
	readonly unit: string;
	readonly quantity: string;
	readonly group?: string;
}

export interface MeterBalance extends PlanMeter {
	readonly usedQuantity: string;
	readonly reservedQuantity: string;
}

export interface PlanUsage {
	readonly planId: string;
	readonly planRevision: number;
	readonly meters: readonly MeterBalance[];
}

export interface ProviderCostExpectation {
	readonly currency: string;
	readonly estimated: readonly {
		readonly resource: string;
		readonly minorUnits: number;
	}[];
	readonly uncosted: readonly {
		readonly eventType: string;
		readonly unit: string;
	}[];
}

export interface TenantBilling extends MeteringSink, PlanAdmission {
	initialize(): Promise<void>;
	publishPlan(plan: Plan): Promise<Plan>;
	subscribe(subscription: Subscription): Promise<Subscription>;
	endSubscription(end: SubscriptionEnd): Promise<void>;
	readUsage(
		query: TenantPeriod & { readonly groupBy?: BillingDimension },
	): Promise<readonly UsageTotal[]>;
	readPlanUsage(query: TenantPeriod): Promise<PlanUsage | undefined>;
	listHeldAdmissions(query: TenantPeriod): Promise<readonly HeldAdmission[]>;
	closePeriod(query: TenantPeriod): Promise<Invoice>;
	listInvoices(tenantId: string): Promise<readonly Invoice[]>;
	chargeInvoice(
		invoiceId: string,
		provider: BillingProvider,
	): Promise<InvoiceCharge>;
	expectProviderCosts(query: {
		readonly periodId: string;
		readonly tenantId?: string;
		readonly costBook: ProviderCostBook;
	}): Promise<ProviderCostExpectation>;
}

export type BillingDenialCode =
	| "invalid"
	| "usage-conflict"
	| "plan-conflict"
	| "plan-unknown"
	| "currency-conflict"
	| "period-started"
	| "period-open"
	| "period-closed"
	| "earlier-period-open"
	| "no-plan"
	| "nothing-to-invoice"
	| "unpriced-usage"
	| "admission-released"
	| "invoice-unknown"
	| "provider-conflict";

export class BillingDeniedError extends Error {
	readonly code: BillingDenialCode;
	constructor(code: BillingDenialCode, message: string) {
		super(message);
		this.name = "BillingDeniedError";
		this.code = code;
	}
}

export class BillingUnavailableError extends Error {
	readonly code = "unavailable";
	constructor(cause: Error) {
		super("tenant billing is unavailable; the outcome is unknown", { cause });
		this.name = "BillingUnavailableError";
	}
}

export interface TenantBillingConnection {
	readonly billing: TenantBilling;
	close(): Promise<void>;
}
