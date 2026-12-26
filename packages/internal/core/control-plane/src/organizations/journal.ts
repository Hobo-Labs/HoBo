import type { DurableEventStore, EventEnvelope } from "@hobo/core";
import { CueConstraintError } from "@hobo/core/cue";
import type { ParsedOrganization } from "../_generated/cue/organizations/parse.js";
import { type OrganizationPermission, organizationPermits } from "./access.js";
import { OrganizationError, unreadable } from "./errors.js";
import { applyFact, organizationStream, parseFact } from "./events.js";

export async function foldTenantStream(
	store: Pick<DurableEventStore, "read">,
	stream: string,
	tenant: string,
	apply: (event: EventEnvelope) => void,
	invalid: () => Error,
): Promise<number> {
	let expectedSeq = 0;
	for await (const event of store.read(stream)) {
		if (event.tenant !== tenant || event.seq !== expectedSeq + 1)
			throw invalid();
		try {
			apply(event);
		} catch (error) {
			throw error instanceof CueConstraintError ? invalid() : error;
		}
		expectedSeq = event.seq;
	}
	return expectedSeq;
}

export async function readOrganizations(
	store: Pick<DurableEventStore, "read">,
	tenant: string,
) {
	const organizations = new Map<string, ParsedOrganization>();
	const expectedSeq = await foldTenantStream(
		store,
		organizationStream(tenant),
		tenant,
		(event) => {
			applyFact(organizations, parseFact(event));
		},
		unreadable,
	);
	return { organizations, expectedSeq };
}

export function authorized(
	organizations: ReadonlyMap<string, ParsedOrganization>,
	principal: string,
	id: string,
	permission: OrganizationPermission,
): ParsedOrganization {
	const organization = organizations.get(id);
	if (
		organization === undefined ||
		!organizationPermits(organization, principal, "read")
	)
		throw new OrganizationError("not-found", "organization not found");
	if (!organizationPermits(organization, principal, permission))
		throw new OrganizationError(
			"forbidden",
			"your role does not allow this change",
		);
	return organization;
}
