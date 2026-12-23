import type {
	TenantQuotaClaim,
	TenantQuotaClaimReference,
	TenantQuotaClaimRequest,
	TenantQuotaClosure,
	TenantQuotaLimit,
	TenantQuotaLimitChange,
	TenantQuotaUsage,
} from "../_generated/cue/tenant_quota/types.js";

export type {
	TenantQuotaClaim,
	TenantQuotaClaimReference,
	TenantQuotaClaimRequest,
	TenantQuotaClosure,
	TenantQuotaLimit,
	TenantQuotaLimitChange,
	TenantQuotaReference,
	TenantQuotaResourceKind,
	TenantQuotaResourceUsage,
	TenantQuotaUsage,
} from "../_generated/cue/tenant_quota/types.js";

export interface TenantQuotaAuthority {
	readonly persistence: "durable-postgres";
	initialize(): Promise<void>;
	setLimit(change: TenantQuotaLimitChange): Promise<TenantQuotaLimit>;
	claim(request: TenantQuotaClaimRequest): Promise<{
		readonly kind: "claimed" | "existing";
		readonly claim: TenantQuotaClaim;
	}>;
	release(reference: TenantQuotaClaimReference): Promise<{
		readonly kind: "released" | "existing";
		readonly claim: TenantQuotaClaim;
	}>;
	readUsage(tenantId: string): Promise<TenantQuotaUsage | undefined>;
	closeTenant(tenantId: string): Promise<{
		readonly kind: "closed" | "existing";
		readonly closure: TenantQuotaClosure;
	}>;
}

export type TenantQuotaDenialCode =
	| "invalid"
	| "conflict"
	| "revision-conflict"
	| "no-limit"
	| "limit-reached"
	| "claim-released"
	| "claim-unknown"
	| "tenant-closed";

export class TenantQuotaDeniedError extends Error {
	readonly code: TenantQuotaDenialCode;
	constructor(code: TenantQuotaDenialCode, message: string) {
		super(message);
		this.code = code;
		this.name = "TenantQuotaDeniedError";
	}
}

export class TenantQuotaUnavailableError extends Error {
	readonly code = "unavailable";
	constructor(cause: Error) {
		super("tenant quota authority is unavailable; the outcome is unknown", {
			cause,
		});
		this.name = "TenantQuotaUnavailableError";
	}
}
