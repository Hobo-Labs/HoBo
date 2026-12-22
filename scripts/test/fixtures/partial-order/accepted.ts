import type { EpochMs } from "@hobo/core/measure";
import { compareCodeUnits, compareInstants, compareSemver, parseInstant, semver } from "@hobo/core/order";

interface Lease {
	readonly holder: string;
	readonly expiresAt: string;
	readonly timeoutMs: number;
}

export function sortedNames(names: string[]): string[] {
	return names.sort();
}

export function sortedCounts(counts: number[]): number[] {
	return counts.sort((left, right) => left - right);
}

export function isExpired(lease: Lease, now: string): boolean {
	return compareInstants(parseInstant(lease.expiresAt), parseInstant(now)) < 0;
}

export function newerVersion(version: string, candidateVersion: string): boolean {
	return compareSemver(semver(candidateVersion), semver(version)) > 0;
}

export function timedOut(lease: Lease, elapsedMs: number): boolean {
	return elapsedMs > lease.timeoutMs;
}

export function byHolder(leases: Lease[]): Lease[] {
	return leases.sort((left, right) => compareCodeUnits(left.holder, right.holder));
}

export function deadlineReached(deadline: Date, now: Date): boolean {
	return now >= deadline;
}

declare function startOf(): EpochMs | undefined;

export function elapsed(stoppedAt: EpochMs): number {
	const startedAt = startOf();
	return startedAt !== undefined && startedAt <= stoppedAt ? stoppedAt - startedAt : 0;
}

export function hasExpired(now = Date.now) {
	const sessions = new Map<string, { expires: number }>();
	return (key: string) => {
		const pending = sessions.get(key);
		const approvedAt = now();
		return !pending || pending.expires <= approvedAt;
	};
}
