import {
	definePolicyRule,
	evaluatePolicyPack,
	type PolicyPack,
} from "@hobo/contracts";
import type {
	Organization,
	Role,
} from "../_generated/cue/organizations/types.js";

export type OrganizationPermission = "read" | "configure" | "administer";

const GRANTS = {
	owner: ["read", "configure", "administer"],
	operator: ["read", "configure"],
	viewer: ["read"],
} satisfies Record<Role, readonly OrganizationPermission[]>;

const ROLE_PACK: PolicyPack = {
	id: "hobo.organizations/roles",
	version: "1.0.0",
	rules: [
		definePolicyRule({
			id: "organization-role-grants-action",
			when: () => true,
			decide: ({ subject, action }) => {
				const granted = Object.entries(GRANTS).some(
					([role, permissions]) =>
						subject.roles?.includes(role) === true &&
						permissions.some(
							(permission) => action === `organization.${permission}`,
						),
				);
				return granted
					? { effect: "allow", reason: "the member's role grants the action" }
					: { effect: "deny", reason: "no role grants the action" };
			},
		}),
	],
};

export function organizationPermits(
	organization: Organization,
	principal: string,
	permission: OrganizationPermission,
): boolean {
	const member = organization.members.find(
		(entry) => entry.principal === principal,
	);
	return (
		evaluatePolicyPack({
			pack: ROLE_PACK,
			request: {
				subject: {
					kind: "user",
					id: principal,
					roles: member === undefined ? [] : [member.role],
				},
				action: `organization.${permission}`,
				resource: { kind: "organization", id: organization.id },
				phase: permission === "read" ? "observe" : "apply",
			},
		}).decision.effect === "allow"
	);
}
