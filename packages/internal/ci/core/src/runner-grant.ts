import type { Job, Offer } from "./_generated/ci_pb.js";

export function runnerTarget(offer: Offer) {
	return JSON.stringify([
		offer.id,
		offer.provider,
		offer.providerAccountId,
		offer.backend,
		offer.runsOn,
		offer.sandboxPricing?.vcpus,
		offer.sandboxPricing?.memoryMb,
	]);
}
export function grantedRunner(
	demand: Pick<Job, "machine" | "runnerGrant">,
	offer: Offer,
	at: string,
) {
	const grant = demand.runnerGrant;
	if (!grant) return demand.machine === undefined;
	return (
		Date.parse(grant.expiresAt) > Date.parse(at) &&
		grant.targets.includes(runnerTarget(offer))
	);
}
