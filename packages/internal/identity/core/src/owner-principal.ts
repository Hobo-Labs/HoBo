import {
	type Authority,
	type Capability,
	createCapabilityMint,
	type Principal,
} from "./capability.js";

export type OwnerPrincipal = Capability<"owner">;

export interface PrincipalAuthority<Held extends Principal> {
	isCurrent(principal: Held, now: string): boolean;
}

export interface OwnerAuthority extends PrincipalAuthority<OwnerPrincipal> {
	issue(authority: Authority): OwnerPrincipal;
	end(principal: OwnerPrincipal): void;
}

export function createOwnerAuthority(): OwnerAuthority {
	const mint = createCapabilityMint("owner");
	const ended = new WeakSet<OwnerPrincipal>();
	return {
		issue(authority) {
			for (const field of ["subject", "tenant", "namespace"] as const)
				if (authority[field] === "")
					throw new TypeError(`an owner principal needs a ${field}`);
			if (!Number.isFinite(Date.parse(authority.expiresAt)))
				throw new TypeError("an owner principal needs an expiry time");
			return mint.mint(authority, {});
		},
		end(principal) {
			if (mint.owns(principal)) ended.add(principal);
		},
		isCurrent(principal, now) {
			const nowMs = Date.parse(now);
			return (
				mint.owns(principal) &&
				!ended.has(principal) &&
				Number.isFinite(nowMs) &&
				nowMs < Date.parse(principal.authority.expiresAt)
			);
		},
	};
}
