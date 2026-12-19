import {
	durationMs,
	type EpochMs,
	epochMs,
	epochMsAfter,
} from "@hobo/core/measure";
import { SecretStoreError } from "@hobo/identity-secret-store-claim";

function parsedClaimTime(parse: () => EpochMs, what: string): EpochMs {
	try {
		return parse();
	} catch (error) {
		if (!(error instanceof RangeError)) throw error;
		throw new SecretStoreError(
			"SECRET_STORE_INVALID",
			`${what} is not a whole-millisecond UTC time`,
		);
	}
}

export function claimClock(now: Date): EpochMs {
	return parsedClaimTime(() => epochMs(now.getTime()), "the claim clock");
}

export function claimInstant(value: number): EpochMs {
	return parsedClaimTime(() => epochMs(value), "the claim deadline");
}

export function claimDeadline(nowMs: EpochMs, ttlMs: number): EpochMs {
	return parsedClaimTime(
		() => epochMsAfter(nowMs, durationMs(ttlMs)),
		"the claim deadline",
	);
}
