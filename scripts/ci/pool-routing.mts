export type PoolHealthState = "healthy" | "degraded" | "unproven" | "down";

export type PoolObservation<Tier extends string = string> = Readonly<{
	id: string;
	label: string;
	tier: Tier;
	health: PoolHealthState;
	freeSlots: number;
	reason: string;
	idleOnPage?: number | undefined;
	trafficShare?: number | undefined;
	sample?: number | undefined;
}>;

export type PoolStanding = "proven" | "probational" | "excluded";

export type EligiblePool<Tier extends string = string> = Readonly<{
	id: string;
	label: string;
	tier: Tier;
	freeSlots: number;
	reason: string;
	standing: Exclude<PoolStanding, "excluded">;
}>;

export const HOSTED_FALLBACK_RUNNER = "ubuntu-24.04";

export type PoolChoice<Tier extends string = string> =
	| Readonly<{
			kind: "pool";
			pool: EligiblePool<Tier>;
			ticket: number;
			totalFreeSlots: number;
			eligible: readonly EligiblePool<Tier>[];
	  }>
	| Readonly<{
			kind: "hosted";
			runner: typeof HOSTED_FALLBACK_RUNNER;
			totalFreeSlots: 0;
			eligible: readonly EligiblePool<Tier>[];
	  }>;

const STANDING_RANK = {
	excluded: 0,
	probational: 1,
	proven: 2,
} as const satisfies Record<PoolStanding, number>;

export function poolStanding(
	observation: Pick<
		PoolObservation,
		"health" | "idleOnPage" | "trafficShare" | "sample"
	>,
): PoolStanding {
	if (observation.health === "down") return "excluded";
	if (observation.health === "healthy") return "proven";
	if (
		observation.health === "unproven" &&
		usableSlots(observation.idleOnPage ?? 0) > 0
	)
		return "proven";
	const share = observation.trafficShare ?? 0;
	const sample = observation.sample ?? 1;
	return Number.isFinite(share) &&
		Number.isFinite(sample) &&
		share > 0 &&
		sample >= 0 &&
		sample < share
		? "probational"
		: "excluded";
}

export function normalizeRouteRequest<Mode extends string>(
	mode: Mode,
): Exclude<Mode, "boat"> | "auto" {
	return mode === "boat" ? "auto" : (mode as Exclude<Mode, "boat">);
}

export function usableSlots(freeSlots: number): number {
	return Number.isSafeInteger(freeSlots) && freeSlots > 0 ? freeSlots : 0;
}

const byLabelThenId = (
	left: Readonly<{ label: string; id: string }>,
	right: Readonly<{ label: string; id: string }>,
) =>
	left.label < right.label
		? -1
		: left.label > right.label
			? 1
			: left.id < right.id
				? -1
				: left.id > right.id
					? 1
					: 0;

export function eligiblePools<Tier extends string>(
	observations: readonly PoolObservation<Tier>[],
): EligiblePool<Tier>[] {
	const merged = new Map<
		string,
		{ first: PoolObservation<Tier>; standing: PoolStanding; slots: number }
	>();
	for (const observation of [...observations].sort(byLabelThenId)) {
		const standing = poolStanding(observation);
		const slots = usableSlots(observation.freeSlots);
		const seen = merged.get(observation.label);
		merged.set(
			observation.label,
			seen === undefined
				? { first: observation, standing, slots }
				: {
						first: seen.first,
						standing:
							STANDING_RANK[standing] < STANDING_RANK[seen.standing]
								? standing
								: seen.standing,
						slots: Math.min(seen.slots, slots),
					},
		);
	}
	const tiered = (standing: Exclude<PoolStanding, "excluded">) => {
		const pools: EligiblePool<Tier>[] = [];
		for (const pool of merged.values())
			if (pool.standing === standing && pool.slots > 0)
				pools.push({
					id: pool.first.id,
					label: pool.first.label,
					tier: pool.first.tier,
					freeSlots: pool.slots,
					reason: pool.first.reason,
					standing,
				});
		return pools.sort(byLabelThenId);
	};
	const proven = tiered("proven");
	return proven.length > 0 ? proven : tiered("probational");
}

export function ticketFor(draw: number, total: number): number {
	if (!Number.isFinite(draw) || draw < 0 || draw >= 1)
		throw new RangeError(`a routing draw must be in [0, 1), not ${draw}`);
	if (!Number.isSafeInteger(total) || total < 1)
		throw new RangeError(`a ticket needs a positive total, not ${total}`);
	return Math.min(Math.floor(draw * total), total - 1);
}

export function ticketOwner<Tier extends string>(
	eligible: readonly EligiblePool<Tier>[],
	ticket: number,
): EligiblePool<Tier> {
	let seen = 0;
	for (const pool of eligible) {
		seen += pool.freeSlots;
		if (ticket < seen) return pool;
	}
	throw new RangeError(`ticket ${ticket} is past ${seen} free slot(s)`);
}

export function choosePool<Tier extends string>(
	observations: readonly PoolObservation<Tier>[],
	draw: number,
): PoolChoice<Tier> {
	const eligible = eligiblePools(observations);
	const totalFreeSlots = eligible.reduce(
		(sum, pool) => sum + pool.freeSlots,
		0,
	);
	if (totalFreeSlots === 0)
		return {
			kind: "hosted",
			runner: HOSTED_FALLBACK_RUNNER,
			totalFreeSlots: 0,
			eligible,
		};
	const ticket = ticketFor(draw, totalFreeSlots);
	return {
		kind: "pool",
		pool: ticketOwner(eligible, ticket),
		ticket,
		totalFreeSlots,
		eligible,
	};
}

export function drawFor(runId: string, salt = "equal-capacity"): number {
	let hash = 0x811c9dc5;
	for (const char of `${runId}:${salt}`) {
		hash ^= char.codePointAt(0) ?? 0;
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash / 0x1_0000_0000;
}
