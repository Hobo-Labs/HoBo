import type { OwnedOneTimeActionStore } from "@hobo/claims";
import type { EpochMs } from "@hobo/core/measure";
import type { OwnerPrincipal } from "@hobo/identity-core";
import { sealOwnedClaimAction } from "@hobo/identity-secret-store-claim";

export type ClaimActionCustody = Readonly<{
	store: OwnedOneTimeActionStore;
	owner: OwnerPrincipal;
}>;

type ClaimActionInput = Readonly<{
	id: string;
	audience: string;
	value: string;
	expiresAtMs: EpochMs;
	nowMs: EpochMs;
	singleUse?: boolean;
}>;

export function sealCustodyAction(
	custody: ClaimActionCustody,
	action: ClaimActionInput,
): Promise<string> {
	return sealOwnedClaimAction({
		store: custody.store,
		owner: custody.owner,
		...action,
	});
}

export async function redeemCustodyAction(
	custody: ClaimActionCustody,
	action: Readonly<{ id: string; audience: string; nowMs: number }>,
): Promise<string> {
	const redeemed = await custody.store.redeem({
		id: action.id,
		principal: custody.owner,
		audience: action.audience,
		now: action.nowMs,
	});
	return redeemed.value;
}
