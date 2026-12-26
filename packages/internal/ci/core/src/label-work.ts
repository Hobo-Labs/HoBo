import { create } from "@bufbuild/protobuf";
import { minorUnits } from "@hobo/core/measure";
import { type Lease, LeaseSchema, type Offer } from "./_generated/ci_pb.js";
import { allocationQuote } from "./decimal-allocation.js";
import { ACTIVE_STATES, shouldCountLocalUsage } from "./usage-watermark.js";

export type MinuteQuote = Readonly<{
	free: number;
	reservedFree: number;
	paid: number;
}>;

export function offerMinuteQuote(
	offer: Offer,
	leases: readonly Lease[],
	minutes: number,
): MinuteQuote {
	const consumed = leases
		.filter(
			(lease) =>
				lease.provider === offer.provider &&
				lease.providerAccountId === offer.providerAccountId,
		)
		.flatMap((lease) => {
			if (ACTIVE_STATES.has(lease.state)) return [lease.reservedFreeMinutes];
			return lease.state === "completed" &&
				shouldCountLocalUsage(lease, offer.observedAt)
				? [lease.billedFreeMinutes]
				: [];
		});
	return allocationQuote(
		offer.freeMinutes,
		consumed,
		minutes,
		minorUnits(offer.priceMicrosPerMinute),
	);
}

export function usageBeyondReport(
	usage: readonly Lease[],
	reportedMicros: number,
): Lease[] {
	let covered = reportedMicros;
	return usage.map((lease) => {
		const absorbed = Math.min(covered, lease.paidMicros);
		covered -= absorbed;
		return create(LeaseSchema, {
			...lease,
			paidMicros: lease.paidMicros - absorbed,
		});
	});
}
