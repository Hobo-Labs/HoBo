import type { OwnedOneTimeActionStore } from "@hobo/claims";
import type { OwnerPrincipal } from "@hobo/identity-core";
import { checkClaimAction } from "./_generated/cue/secret_store_claim/parse.js";
import type { ClaimAction } from "./_generated/cue/secret_store_claim/types.js";
import { secretStoreError } from "./errors.js";

export type ClaimActionOpener = (input: {
	readonly sealedValue: string;
	readonly nowMs: number;
}) => Promise<ClaimAction>;

export class PresentedClaimAction {
	readonly verificationUri: string;
	readonly userCode: string;
	readonly expiresAtMs: number;
	readonly presentedAtMs: number;

	private constructor(fields: Readonly<ClaimAction>, presentedAtMs: number) {
		this.verificationUri = fields.verificationUri;
		this.userCode = fields.userCode;
		this.expiresAtMs = fields.expiresAtMs;
		this.presentedAtMs = presentedAtMs;
		Object.freeze(this);
	}

	static present(value: ClaimAction, nowMs: number): PresentedClaimAction {
		if (!Number.isSafeInteger(nowMs))
			secretStoreError(
				"SECRET_STORE_INVALID",
				"a claim action is presented against a whole-millisecond clock",
			);
		const checked = checkClaimAction(value);
		if (!checked.ok)
			return secretStoreError(
				"SECRET_STORE_INVALID",
				`the provider's claim action failed #ClaimAction at ${checked.violations
					.map((violation) => violation.path || "/")
					.join(", ")}`,
			);
		if (checked.value.expiresAtMs <= nowMs)
			secretStoreError(
				"SECRET_STORE_CLAIM_EXPIRED",
				"the provider answered with a claim code that has already expired",
			);
		return new PresentedClaimAction(checked.value, nowMs);
	}
}

export async function openOwnedClaimAction(input: {
	readonly store: Pick<OwnedOneTimeActionStore, "redeem">;
	readonly principal: OwnerPrincipal;
	readonly id: string;
	readonly audience: string;
	readonly nowMs: number;
	readonly opener: ClaimActionOpener;
}): Promise<PresentedClaimAction> {
	const redeemed = await input.store.redeem({
		id: input.id,
		principal: input.principal,
		audience: input.audience,
		now: input.nowMs,
	});
	return PresentedClaimAction.present(
		await input.opener({ sealedValue: redeemed.value, nowMs: input.nowMs }),
		input.nowMs,
	);
}
