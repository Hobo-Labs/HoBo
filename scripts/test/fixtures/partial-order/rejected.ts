interface Lease {
	readonly holder: string;
	readonly expiresAt: string;
}

export function sortedCounts(counts: number[]): number[] {
	return counts.sort();
}

export function sortedLeases(leases: Lease[]): Lease[] {
	return leases.toSorted();
}

export function isExpired(lease: Lease, now: string): boolean {
	return lease.expiresAt < now;
}

export function newerVersion(version: string, candidateVersion: string): boolean {
	return candidateVersion > version;
}

export function byDueTime(left: Lease, right: Lease): number {
	return left.expiresAt.localeCompare(right.expiresAt);
}

export function byHolder(leases: Lease[]): Lease[] {
	return leases.sort((left, right) => left.holder > right.holder);
}

export function compareLeases(left: Lease, right: Lease): boolean {
	return left.holder < right.holder;
}

import type { EpochMs as InstantMs } from "@hobo/core/measure";

export function defaultTimeSort(values: InstantMs[]): InstantMs[] {
	return values.sort();
}

export function textTime<EpochMs extends string>(startedAt: EpochMs, stoppedAt: EpochMs): boolean {
	return startedAt <= stoppedAt;
}

export function byClockText(record: { expires: string }, now = () => "text"): number {
	const approvedAt = now();
	return record.expires <= approvedAt ? 1 : 0;
}
