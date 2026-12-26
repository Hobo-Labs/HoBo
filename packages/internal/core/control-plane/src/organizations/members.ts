import { createHash } from "node:crypto";
import { compareInstants, instant } from "@hobo/core/order";
import type {
	Invitation,
	Organization,
} from "../_generated/cue/organizations/types.js";
import { ERASED_PRINCIPAL_PREFIX } from "../orchestrator/ownership.js";

export const INVITATION_LIFETIME_MS = 7 * 24 * 3_600_000;

export const isErased = (principal: string) =>
	principal.startsWith(ERASED_PRINCIPAL_PREFIX);

export const invitationDigest = (code: string) =>
	createHash("sha256")
		.update("hobo-organization-invitation/v1\u0000")
		.update(code)
		.digest("hex");

export const hasOtherOwner = (
	{ members }: Organization,
	principal: string,
): boolean =>
	members.some(
		(member) =>
			member.role === "owner" &&
			member.principal !== principal &&
			!isErased(member.principal),
	);

export const pendingInvitations = (
	{ invitations }: Organization,
	nowMs: number,
): readonly Invitation[] =>
	invitations.filter(
		({ inviter, expiresAtMs }) =>
			!isErased(inviter) &&
			compareInstants(instant(expiresAtMs), instant(nowMs)) > 0,
	);
