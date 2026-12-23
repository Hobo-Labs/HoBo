export type TenantLifecycleErrorCode =
	| "tenant-closed"
	| "tenant-open"
	| "tenant-unknown"
	| "closure-blocked"
	| "operator-tenant"
	| "reserved-stream"
	| "append-unconfirmed"
	| "confirmation-mismatch"
	| "erasure-evidence-stale"
	| "effect-unsealed"
	| "snapshot-unsealed"
	| "key-missing"
	| "sealed-event-invalid";

export class TenantLifecycleError extends Error {
	readonly code: TenantLifecycleErrorCode;
	constructor(code: TenantLifecycleErrorCode, message: string) {
		super(message);
		this.name = "TenantLifecycleError";
		this.code = code;
	}
}
