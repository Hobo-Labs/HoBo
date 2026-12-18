/**
 * The claim that hands a secret store to its owner, as a HoBo claim bundle
 * (`@hobo/claims`), so `hobo claim status|open|finalize` drives it like any
 * other ownership ceremony.
 */
import type {
	ClaimBundle,
	ClaimItem,
	CreatorAuthorityAfterClaim,
	CredentialContinuity,
	OwnedOneTimeActionStore,
	OwnershipTransitionMode,
} from "@hobo/claims";
import type { OwnerPrincipal } from "@hobo/identity-core";
import { secretStoreError } from "./errors.js";

// public-contract: the claim item id `hobo claim open|finalize` takes for the store.
export const SECRET_STORE_CLAIM_ITEM = "secret-store";

/** A bundle id `#SecretStoreBinding.claimBundleId` accepts. */
export function secretStoreBundleId(
	deploymentRef: string,
	nowMs: number,
	suffix = "",
): string {
	const ref = deploymentRef
		.toLowerCase()
		.replaceAll(/[^a-z0-9._-]/gu, "-")
		.slice(0, 64);
	return `secret-store.${ref || "deployment"}.${suffix}${Math.trunc(nowMs)}`;
}

// The file-backed store `hobo claim` uses takes ids of this shape.
const ACTION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

type ClaimActionTiming = Readonly<{
	id: string;
	value: string;
	expiresAtMs: number;
	nowMs: number;
}>;

function checkClaimAction(input: ClaimActionTiming): void {
	if (!ACTION_ID.test(input.id) || input.value === "")
		secretStoreError(
			"SECRET_STORE_INVALID",
			"a claim action needs a plain id and a value",
		);
	if (
		!Number.isSafeInteger(input.expiresAtMs) ||
		!Number.isSafeInteger(input.nowMs)
	)
		secretStoreError(
			"SECRET_STORE_INVALID",
			`the claim action ${input.id} needs whole-millisecond expiry and clock times`,
		);
	if (input.expiresAtMs <= input.nowMs)
		secretStoreError(
			"SECRET_STORE_INVALID",
			`the claim action ${input.id} would already be expired`,
		);
}

export async function sealOwnedClaimAction(input: {
	readonly store: OwnedOneTimeActionStore;
	readonly owner: OwnerPrincipal;
	readonly id: string;
	readonly audience: string;
	readonly value: string;
	readonly expiresAtMs: number;
	readonly nowMs: number;
	readonly singleUse?: boolean;
}): Promise<string> {
	checkClaimAction(input);
	const ref = await input.store.put({
		id: input.id,
		value: input.value,
		owner: input.owner,
		audience: input.audience,
		expiresAt: input.expiresAtMs,
		singleUse: input.singleUse ?? true,
		now: input.nowMs,
	});
	return ref.id;
}

/** One claim item for a secret store, refs only. */
export function secretStoreClaimItem(input: {
	readonly id: string;
	readonly subjectRef: string;
	readonly providerId: string;
	readonly strategy: string;
	readonly mode: OwnershipTransitionMode;
	readonly oneTimeActionRef: string;
	readonly deadlineMs: number;
	readonly credentials: CredentialContinuity;
	readonly creatorAuthorityAfterClaim: CreatorAuthorityAfterClaim;
	readonly verificationRef: string;
}): ClaimItem {
	const item: ClaimItem = {
		id: input.id,
		subjectRef: input.subjectRef,
		subjectKind: "resource",
		providerId: input.providerId,
		claimStrategyRef: `secret-store:${input.strategy}`,
		mode: input.mode,
		oneTimeActionRef: input.oneTimeActionRef,
		deadline: input.deadlineMs,
		continuity: {
			endpoint: "preserved",
			data: "preserved",
			credentials: input.credentials,
		},
		creatorAuthorityAfterClaim: input.creatorAuthorityAfterClaim,
		verificationRef: input.verificationRef,
		// Revocation of HoBo's own bootstrap authority is part of verification

		postClaimActions: [],
		completedPostClaimActions: [],
		status: "pending",
	};
	return Object.freeze(item);
}

/** The bundle: one item per independent ceremony, never called atomic. */
export function secretStoreClaimBundle(input: {
	readonly id: string;
	readonly deploymentRef: string;
	readonly items: readonly ClaimItem[];
}): ClaimBundle {
	if (input.items.length === 0)
		return secretStoreError(
			"SECRET_STORE_INVALID",
			"a claim bundle needs at least one item",
		);
	const deadlines = input.items
		.map((item) => item.deadline)
		.filter((deadline): deadline is number => deadline !== undefined);
	const bundle: ClaimBundle = {
		schemaVersion: "hobo.claim-bundle/v1",
		id: input.id,
		deploymentRef: input.deploymentRef,
		items: input.items,
		dependencyEdges: [],
		atomicity:
			input.items.length === 1 ? "single-resource" : "best-effort-saga",
		...(deadlines.length > 0
			? { earliestDeadline: Math.min(...deadlines) }
			: undefined),
		compensation: {
			onTimeout: "retain-until-provider-expiry",
			onPartialClaim: "continue-and-repair",
		},
		status: "pending",
	};
	return Object.freeze(bundle);
}
