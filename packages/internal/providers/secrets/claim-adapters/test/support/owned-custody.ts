import { type ActionCipher, createOwnedOneTimeActionStore } from "@hobo/claims";
import { createOwnerAuthority } from "@hobo/identity-core";

export function ownedCustody(cipher: ActionCipher) {
	const owners = createOwnerAuthority();
	const ownerNamed = (subject: string) =>
		owners.issue({
			subject,
			tenant: "default",
			namespace: "ci-vercel",
			scope: [],
			expiresAt: "2100-01-01T00:00:00.000Z",
		});
	return {
		store: createOwnedOneTimeActionStore(cipher, { identity: owners }),
		owner: ownerNamed("owner:ada"),
		ownerNamed,
	};
}
