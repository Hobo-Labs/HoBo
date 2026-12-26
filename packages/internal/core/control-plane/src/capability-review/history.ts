import type { EventEnvelope, PrincipalRef } from "@hobo/core";
import { checkCapabilityDecision } from "../_generated/cue/hobo/parse.js";
import type { CapabilityDecision } from "../_generated/cue/hobo/types.js";
import { CLOUD_EVENTS } from "../events.js";
import {
	type CapabilityVersion,
	foldRegistryStream,
	registeredCapabilityVersion,
} from "../registry/catalog.js";

export type CapabilityReviewState =
	| "requested"
	| "approved"
	| "rejected"
	| "replaced";

export type CapabilityReviewStep = Readonly<{
	action: "requested" | "approved" | "rejected";
	actor: PrincipalRef;
	at: string;
	reason?: string;
}>;

export type ReviewedVersion = CapabilityVersion &
	Readonly<{
		state: CapabilityReviewState;
		history: readonly CapabilityReviewStep[];
	}>;

export type CapabilityReview = Readonly<{
	providerId: string;
	latest: ReviewedVersion;
	earlier: readonly ReviewedVersion[];
}>;

type Entry = Omit<ReviewedVersion, "state" | "history"> & {
	readonly history: CapabilityReviewStep[];
};

const DECISIONS = new Map<string, "approved" | "rejected">([
	[CLOUD_EVENTS.ProviderApproved, "approved"],
	[CLOUD_EVENTS.ProviderRejected, "rejected"],
]);

function decisionOf({
	type,
	data,
}: EventEnvelope):
	| (CapabilityDecision & { action: "approved" | "rejected" })
	| undefined {
	const action = DECISIONS.get(type);
	const decision = checkCapabilityDecision(data);
	return action !== undefined && decision.ok
		? { ...decision.value, action }
		: undefined;
}

export function capabilityReviews(
	events: readonly EventEnvelope[],
): ReadonlyMap<string, CapabilityReview> {
	const providers = new Map<string, Map<string, Entry>>();
	for (const event of events) {
		const { type, data, actor, ts: at } = event;
		if (type === CLOUD_EVENTS.ProviderRegistered) {
			const registered = registeredCapabilityVersion(data);
			const providerId = registered?.definitions[0]?.providerId;
			if (registered === undefined || providerId === undefined) continue;
			const versions = providers.get(providerId) ?? new Map<string, Entry>();
			const history = versions.get(registered.version)?.history ?? [];
			versions.delete(registered.version);
			versions.set(registered.version, {
				...registered,
				history: [...history, { action: "requested", actor, at }],
			});
			providers.set(providerId, versions);
			continue;
		}
		const decision = decisionOf(event);
		if (decision === undefined) continue;
		const { action, reason } = decision;
		providers
			.get(decision.providerId)
			?.get(decision.version)
			?.history.push({ action, actor, at, reason });
	}

	const { serving } = foldRegistryStream(events);
	const reviews = new Map<string, CapabilityReview>();
	for (const [providerId, versions] of providers) {
		const [latest, ...earlier] = [...versions.values()]
			.reverse()
			.map((entry, position): ReviewedVersion => {
				const last = entry.history.at(-1)?.action;
				const pending = position === 0 ? "requested" : "replaced";
				return {
					...entry,
					state:
						serving.get(providerId)?.version === entry.version
							? "approved"
							: last === "rejected"
								? "rejected"
								: pending,
				};
			});
		if (latest !== undefined)
			reviews.set(providerId, { providerId, latest, earlier });
	}
	return reviews;
}
