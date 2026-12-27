import type { DurableEventStore } from "@hobo/core";
import { collectStream } from "../store/index.js";
import { CapabilityReviewError } from "./errors.js";
import { capabilityReviews } from "./history.js";

export function capabilityRegistryStream(
	tenant: string,
	organization: string,
): string {
	return `registry:${organization}:${tenant}`;
}

export async function readCapabilityReviews(
	store: Pick<DurableEventStore, "read">,
	tenant: string,
	organization: string,
) {
	const stream = capabilityRegistryStream(tenant, organization);
	const events = await collectStream(store, stream);
	if (
		events.some(
			(event, index) => event.tenant !== tenant || event.seq !== index + 1,
		)
	)
		throw new CapabilityReviewError(
			"journal-invalid",
			"the capability journal holds an event that does not apply",
		);
	return { stream, events, reviews: capabilityReviews(events) };
}
