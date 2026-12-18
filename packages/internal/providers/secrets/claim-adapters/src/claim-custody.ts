import type { OneTimeActionStore, OwnedOneTimeActionStore } from "@hobo/claims";
import type { OwnerPrincipal } from "@hobo/identity-core";
import {
	type ClaimScope,
	sealClaimAction,
	sealOwnedClaimAction,
} from "@hobo/identity-secret-store-claim";

export type ScopedClaimCustody = Readonly<{
	store: OneTimeActionStore;
	scope: ClaimScope;
}>;

export type OwnedClaimCustody = Readonly<{
	store: OwnedOneTimeActionStore;
	owner: OwnerPrincipal;
}>;

export type ClaimActionCustody = ScopedClaimCustody | OwnedClaimCustody;

type ClaimActionInput = Readonly<{
	id: string;
	audience: string;
	value: string;
	expiresAtMs: number;
	nowMs: number;
	singleUse?: boolean;
}>;

export function isOwnedCustody(
	custody: ClaimActionCustody,
): custody is OwnedClaimCustody {
	return "owner" in custody;
}

export function sealCustodyAction(
	custody: ClaimActionCustody,
	action: ClaimActionInput,
): Promise<string> {
	return isOwnedCustody(custody)
		? sealOwnedClaimAction({
				store: custody.store,
				owner: custody.owner,
				...action,
			})
		: sealClaimAction({
				store: custody.store,
				scope: custody.scope,
				...action,
			});
}

export async function redeemCustodyAction(
	custody: ClaimActionCustody,
	action: Readonly<{ id: string; audience: string; nowMs: number }>,
): Promise<string> {
	const redeemed = isOwnedCustody(custody)
		? await custody.store.redeem({
				id: action.id,
				principal: custody.owner,
				audience: action.audience,
				now: action.nowMs,
			})
		: await custody.store.redeem({
				id: action.id,
				tenantId: custody.scope.tenantId,
				projectId: custody.scope.projectId,
				sessionId: custody.scope.sessionId,
				audience: action.audience,
				now: action.nowMs,
			});
	return redeemed.value;
}
