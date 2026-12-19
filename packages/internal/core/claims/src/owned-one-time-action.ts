import { timingSafeEqual } from "node:crypto";
import { compareInstants, instant } from "@hobo/core/order";
import {
	authorizeUse,
	createCapabilityMint,
	type OwnerPrincipal,
	type PrincipalAuthority,
} from "@hobo/identity-core";

import type {
	ActionCipher,
	OneTimeActionAudit,
	OneTimeActionRef,
	RedeemedOneTimeAction,
} from "./one-time-action.js";
import { ClaimError, type Instant } from "./types.js";

export type OneTimeActionOwner = Readonly<{
	subject: string;
	tenant: string;
	namespace: string;
}>;

export type PutOwnedOneTimeActionInput = Readonly<{
	id: string;
	value: string;
	owner: OwnerPrincipal;
	audience: string;
	expiresAt: Instant;
	singleUse: boolean;
	now: Instant;
}>;

export type RedeemOwnedOneTimeActionInput = Readonly<{
	id: string;
	principal: OwnerPrincipal;
	audience: string;
	now: Instant;
}>;

export type OwnedOneTimeActionStore = {
	put(input: PutOwnedOneTimeActionInput): Promise<OneTimeActionRef>;
	redeem(input: RedeemOwnedOneTimeActionInput): Promise<RedeemedOneTimeAction>;
	revoke(id: string): Promise<void>;
	expire(now: Instant): Promise<number>;
	audit(): readonly OneTimeActionAudit[];
};

export type OwnedOneTimeActionStoreOptions = Readonly<{
	identity: PrincipalAuthority<OwnerPrincipal>;
}>;

type StoredAction = {
	readonly sealed: string;
	readonly owner: OneTimeActionOwner;
	readonly audience: string;
	readonly expiresAt: Instant;
	readonly singleUse: boolean;
	redeemed: boolean;
};

export function ownerOf(principal: OwnerPrincipal): OneTimeActionOwner {
	const { subject, tenant, namespace } = principal.authority;
	return Object.freeze({ subject, tenant, namespace });
}

function constantTimeEquals(a: string, b: string): boolean {
	const left = Buffer.from(a, "utf8");
	const right = Buffer.from(b, "utf8");
	if (left.length !== right.length) {
		timingSafeEqual(left, left);
		return false;
	}
	return timingSafeEqual(left, right);
}

function isInstant(value: Instant): boolean {
	return Number.isSafeInteger(value);
}

function isoAt(instant: Instant): string {
	return new Date(instant).toISOString();
}

export type OwnedActionVerdict = "authorized" | "expired" | "denied";

export type OwnedActionUse = Readonly<{
	owner: OneTimeActionOwner;
	expiresAt: Instant;
	principal: OwnerPrincipal;
	now: Instant;
}>;

const actionMint = createCapabilityMint("one-time-action");

export function authorizeOwnedAction(
	identity: PrincipalAuthority<OwnerPrincipal>,
	use: OwnedActionUse,
): OwnedActionVerdict {
	const now = isoAt(use.now);
	if (!identity.isCurrent(use.principal, now)) return "denied";
	const verdict = authorizeUse(
		actionMint.mint(
			{ ...use.owner, scope: [], expiresAt: isoAt(use.expiresAt) },
			{},
		),
		use.principal,
		now,
	);
	if (verdict === "authorized") return "authorized";
	return verdict === "capability-expired" ? "expired" : "denied";
}

function unavailable(): never {
	throw new ClaimError(
		"ONE_TIME_ACTION_EXPIRED",
		"one-time action is not available",
	);
}

export function createOwnedOneTimeActionStore(
	cipher: ActionCipher,
	options: OwnedOneTimeActionStoreOptions,
): OwnedOneTimeActionStore {
	if (!(options?.identity?.isCurrent instanceof Function))
		throw new TypeError(
			"an owned one-time action store needs the owner authority that issues its principals",
		);
	const { identity } = options;
	const actions = new Map<string, StoredAction>();
	const auditLog: OneTimeActionAudit[] = [];

	return {
		async put(input) {
			if (!isInstant(input.now) || !isInstant(input.expiresAt)) {
				throw new ClaimError(
					"ONE_TIME_ACTION_EXPIRED",
					"a one-time action needs whole-millisecond times",
				);
			}
			if (compareInstants(instant(input.expiresAt), instant(input.now)) <= 0) {
				throw new ClaimError(
					"ONE_TIME_ACTION_EXPIRED",
					"a one-time action needs an expiry after now",
				);
			}
			if (!identity.isCurrent(input.owner, isoAt(input.now))) {
				throw new ClaimError(
					"ONE_TIME_ACTION_EXPIRED",
					"a one-time action needs a current owner",
				);
			}
			actions.set(input.id, {
				sealed: cipher.seal(input.value),
				owner: ownerOf(input.owner),
				audience: input.audience,
				expiresAt: input.expiresAt,
				singleUse: input.singleUse,
				redeemed: false,
			});
			auditLog.push({ id: input.id, outcome: "stored", at: input.now });
			return {
				id: input.id,
				audience: input.audience,
				expiresAt: input.expiresAt,
			};
		},

		async redeem(input) {
			if (!isInstant(input.now)) {
				auditLog.push({ id: input.id, outcome: "denied", at: 0 });
				throw new ClaimError(
					"ONE_TIME_ACTION_EXPIRED",
					"one-time action cannot be redeemed against an unknown clock",
				);
			}
			const stored = actions.get(input.id);
			const verdict =
				stored === undefined
					? "denied"
					: authorizeOwnedAction(identity, {
							owner: stored.owner,
							expiresAt: stored.expiresAt,
							principal: input.principal,
							now: input.now,
						});
			if (
				stored === undefined ||
				verdict === "denied" ||
				!constantTimeEquals(stored.audience, input.audience)
			) {
				auditLog.push({ id: input.id, outcome: "denied", at: input.now });
				return unavailable();
			}
			if (verdict === "expired") {
				actions.delete(input.id);
				auditLog.push({ id: input.id, outcome: "expired", at: input.now });
				throw new ClaimError(
					"ONE_TIME_ACTION_EXPIRED",
					"one-time action has expired",
				);
			}
			if (stored.singleUse && stored.redeemed) {
				auditLog.push({ id: input.id, outcome: "replayed", at: input.now });
				throw new ClaimError(
					"ONE_TIME_ACTION_REPLAYED",
					"one-time action has already been redeemed",
				);
			}
			stored.redeemed = true;
			auditLog.push({ id: input.id, outcome: "redeemed", at: input.now });
			return { id: input.id, value: cipher.open(stored.sealed) };
		},

		async revoke(id) {
			if (actions.delete(id)) {
				auditLog.push({ id, outcome: "revoked", at: 0 });
			}
		},

		async expire(now) {
			if (!isInstant(now)) {
				throw new ClaimError(
					"ONE_TIME_ACTION_EXPIRED",
					"one-time actions cannot be expired against an unknown clock",
				);
			}
			let removed = 0;
			for (const [id, stored] of actions) {
				if (compareInstants(instant(stored.expiresAt), instant(now)) <= 0) {
					actions.delete(id);
					auditLog.push({ id, outcome: "expired", at: now });
					removed += 1;
				}
			}
			return removed;
		},

		audit() {
			return [...auditLog];
		},
	};
}
