import {
	checkReleaseBreach,
	checkVerifiedRevision,
	checkWindowHold,
} from "../_generated/cue/releaselineage/parse.js";
import type {
	ReleaseBreach as BreachRecord,
	PreviousRevision,
	VerifiedRevision as RevisionRecord,
	WindowHold,
} from "../_generated/cue/releaselineage/types.js";
import { parseDigest } from "../artifacts/digest.js";

export type { WindowHold };
export type VerifiedRevision = Readonly<RevisionRecord>;
export type ReleaseBreach = Readonly<
	Pick<BreachRecord, "reason"> & { previous?: Readonly<PreviousRevision> }
>;

export function isVerifiedRevision<T>(value: T): value is T & VerifiedRevision {
	return checkVerifiedRevision(value).ok;
}
export function isReleaseBreach<T>(value: T): value is T & ReleaseBreach {
	return checkReleaseBreach(value).ok;
}
export function isWindowHold<T>(value: T): value is T & WindowHold {
	return checkWindowHold(value).ok;
}

const SHELL_SAFE = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/u;
export function keepSetCommand({
	campId,
	currentSetId,
	operationId,
	rolloutStatus,
}: Readonly<{
	campId?: string | undefined;
	currentSetId?: string | undefined;
	operationId?: string | undefined;
	rolloutStatus?: string | undefined;
}>) {
	if (
		rolloutStatus !== "UNKNOWN_OUTCOME" ||
		!campId ||
		!currentSetId ||
		!operationId ||
		!parseDigest(operationId) ||
		!SHELL_SAFE.test(campId) ||
		!SHELL_SAFE.test(currentSetId)
	)
		return;
	return `hobo cd rollback --camp ${campId} --to ${currentSetId} --reason unknown-outcome --idempotency-key keep-${operationId}`;
}
