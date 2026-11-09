/** Closed union of every code the bindings membrane can raise. */
export const BINDING_ERROR_CODES = [
	"BINDING_REQUEST_INVALID",
	"BINDING_ALIAS_DUPLICATE",
	"BINDING_PROJECTION_INVALID",
	"BINDING_OPERATION_UNKNOWN",
	"BINDING_GRANULARITY_CONTRADICTION",
	"BINDING_ENGINE_UNAVAILABLE",
] as const;

export type BindingErrorCode = (typeof BINDING_ERROR_CODES)[number];

export class BindingError extends Error {
	readonly code: BindingErrorCode;

	constructor(code: BindingErrorCode, message: string, cause?: unknown) {
		super(message, cause === undefined ? undefined : { cause });
		this.name = "BindingError";
		this.code = code;
	}
}

/** A raw request failed `parseBindingRequest`. */
export class BindingRequestError extends BindingError {
	constructor(message: string, cause?: unknown) {
		super("BINDING_REQUEST_INVALID", message, cause);
		this.name = "BindingRequestError";
	}
}

/** Two requests in one activation claim the same alias. */
export class BindingAliasDuplicateError extends BindingError {
	constructor(alias: string) {
		super("BINDING_ALIAS_DUPLICATE", `duplicate binding alias "${alias}"`);
		this.name = "BindingAliasDuplicateError";
	}
}

/** Binding/connectivity pair cannot be materialized on the local lane. */
export class BindingProjectionError extends BindingError {
	constructor(message: string) {
		super("BINDING_PROJECTION_INVALID", message);
		this.name = "BindingProjectionError";
	}
}

/** A requested operation is not in the engine's client surface. */
export class BindingOperationUnknownError extends BindingError {
	constructor(message: string) {
		super("BINDING_OPERATION_UNKNOWN", message);
		this.name = "BindingOperationUnknownError";
	}
}

/** Requested client is wider than `.allow()` grants (plan-phase contradiction). */
export class BindingGranularityError extends BindingError {
	constructor(message: string) {
		super("BINDING_GRANULARITY_CONTRADICTION", message);
		this.name = "BindingGranularityError";
	}
}

/** No local engine, or a malformed one, offers the client surface. */
export class BindingEngineUnavailableError extends BindingError {
	constructor(message: string) {
		super("BINDING_ENGINE_UNAVAILABLE", message);
		this.name = "BindingEngineUnavailableError";
	}
}
