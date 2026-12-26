export type CapabilityReviewErrorCode =
	| "not-found"
	| "own-request"
	| "version-changed"
	| "already-decided"
	| "nothing-to-review"
	| "built-in"
	| "busy"
	| "journal-invalid";

export class CapabilityReviewError extends Error {
	readonly code: CapabilityReviewErrorCode;
	constructor(code: CapabilityReviewErrorCode, message: string) {
		super(message);
		this.name = "CapabilityReviewError";
		this.code = code;
	}
}
