import type {
	ActiveSvidRecord,
	OwnerAuthority,
	OwnerPrincipal,
} from "../../src/index.js";

const authority = {
	subject: "owner:ada",
	tenant: "tenant-a",
	namespace: "project-a",
	scope: [],
	expiresAt: "2099-01-01T00:00:00.000Z",
};

// @ts-expect-error
export const forgedOwner: OwnerPrincipal = { authority };

export function ownerIsNotAnSvid(owner: OwnerPrincipal): ActiveSvidRecord {
	// @ts-expect-error
	return owner;
}

export function ownerAuthorityChecksOnlyOwners(
	owners: OwnerAuthority,
	svid: ActiveSvidRecord,
): boolean {
	// @ts-expect-error
	return owners.isCurrent(svid, "2026-06-27T00:00:00.000Z");
}
