import type { Lease, Offer } from "@hobo/ci-core";
import { isIsolatedProvider } from "./runner-tiers.js";

export function isSandboxOffer(
	offer: Pick<Offer, "provider" | "backend">,
): boolean {
	return offer.provider === "vercel" && offer.backend === "sandbox";
}

export function isIsolatedContainerOffer(
	offer: Pick<Offer, "provider" | "backend">,
): boolean {
	return (
		(offer.provider === "hobo-box-worker" || offer.provider === "kubernetes") &&
		offer.backend === "isolated-container"
	);
}

export function isIsolatedHostOffer(
	offer: Pick<Offer, "provider" | "backend">,
): boolean {
	return isSandboxOffer(offer) || isIsolatedContainerOffer(offer);
}

export function isIsolatedHostLease(
	lease: Pick<Lease, "provider"> & {
		backend?: string;
		runsOn?: string;
	},
): boolean {
	if (lease.provider === "vercel" || lease.provider === "hobo-box-worker")
		return true;
	if (lease.provider !== "kubernetes" || lease.backend === undefined)
		return false;
	return isIsolatedProvider(lease.provider, lease.backend, lease.runsOn ?? "");
}

export function isolatedJobRequiresHost(
	job: { isolatedRequired?: boolean },
	lease: Pick<Lease, "provider">,
): boolean {
	return !!job.isolatedRequired || lease.provider === "vercel";
}
