import type { OneTimeActionStore } from "@hobo/claims";
import { epochMs } from "@hobo/core/measure";
import { sealClaimAction, secretStoreBundleId } from "../src/index.js";

declare const store: OneTimeActionStore;
const scope = { tenantId: "t", projectId: "p", sessionId: "s" };
const now = epochMs(1);

export function claimTimesMustBeParsed() {
	// @ts-expect-error
	secretStoreBundleId("ref", Date.now());
	sealClaimAction({
		store,
		scope,
		id: "owner",
		audience: "infisical",
		value: "bearer",
		// @ts-expect-error
		expiresAtMs: Number.NaN,
		nowMs: now,
	});
	sealClaimAction({
		store,
		scope,
		id: "owner",
		audience: "infisical",
		value: "bearer",
		expiresAtMs: epochMs(2),
		// @ts-expect-error
		nowMs: Number.POSITIVE_INFINITY,
	});
	return secretStoreBundleId("ref", now);
}
