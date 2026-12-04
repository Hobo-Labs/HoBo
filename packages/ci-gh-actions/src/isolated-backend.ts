import { isIsolatedFleetProvider, type Lease, type Offer } from "@hobo/ci";

/** Vercel Sandbox JIT isolation (metered). */
export function isSandboxOffer(
	offer: Pick<Offer, "provider" | "backend">,
): boolean {
	return offer.provider === "vercel" && offer.backend === "sandbox";
}

/** Operator-owned ephemeral container JIT isolation (budget-free). */
export function isIsolatedContainerOffer(
	offer: Pick<Offer, "provider" | "backend" | "runsOn">,
): boolean {
	return isIsolatedFleetProvider(offer.provider, offer.backend, offer.runsOn);
}

export function isIsolatedHostOffer(
	offer: Pick<Offer, "provider" | "backend" | "runsOn">,
): boolean {
	return isSandboxOffer(offer) || isIsolatedContainerOffer(offer);
}

export function isolatedJobRequiresHost(
	job: { isolatedRequired?: boolean },
	lease: Pick<Lease, "provider">,
): boolean {
	return !!job.isolatedRequired || lease.provider === "vercel";
}
