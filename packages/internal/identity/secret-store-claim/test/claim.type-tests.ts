import type { OwnedOneTimeActionStore } from "@hobo/claims";
import { epochMs } from "@hobo/core/measure";
import type { OwnerPrincipal } from "@hobo/identity-core";
import { sealOwnedClaimAction, secretStoreBundleId } from "../src/index.js";

declare const store: OwnedOneTimeActionStore;
declare const owner: OwnerPrincipal;
const now = epochMs(1);

export function claimTimesMustBeParsed() {
	// @ts-expect-error
	secretStoreBundleId("ref", Date.now());
	sealOwnedClaimAction({
		store,
		owner,
		id: "owner",
		audience: "infisical",
		value: "bearer",
		// @ts-expect-error
		expiresAtMs: Number.NaN,
		nowMs: now,
	});
	sealOwnedClaimAction({
		store,
		owner,
		id: "owner",
		audience: "infisical",
		value: "bearer",
		expiresAtMs: epochMs(2),
		// @ts-expect-error
		nowMs: Number.POSITIVE_INFINITY,
	});
	return secretStoreBundleId("ref", now);
}
