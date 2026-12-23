import {
	checkReleaseBreach,
	checkVerifiedRevision,
} from "../_generated/cue/releaselineage/parse.js";
import type {
	ReleaseBreach as BreachRecord,
	PreviousRevision,
	VerifiedRevision as RevisionRecord,
} from "../_generated/cue/releaselineage/types.js";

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
