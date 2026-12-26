export class RetryLater extends Error {
	constructor(
		readonly retryAfterMs: number,
		message: string,
	) {
		super(message);
		this.name = "RetryLater";
	}
}

export class StoreUnavailable extends RetryLater {
	constructor(retryAfterMs: number) {
		super(retryAfterMs, "store unavailable; not retried yet");
		this.name = "StoreUnavailable";
	}
}

export class PlanUsageUndelivered extends RetryLater {
	constructor(retryAfterMs: number) {
		super(retryAfterMs, "plan usage not delivered; it stays queued");
		this.name = "PlanUsageUndelivered";
	}
}
