// domain-view:
export interface Quota {
	readonly limit: number;
	readonly windowMs: number;
}

// domain-view:
export interface RateLimitPolicy {
	readonly capacity: number;
	readonly refillTokens: number;
	readonly refillIntervalMs: number;
	readonly quota?: Quota;
}
