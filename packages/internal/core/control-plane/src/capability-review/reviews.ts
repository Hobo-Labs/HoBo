import {
	type DurableEventStore,
	type EventInput,
	parseProviderTerms,
} from "@hobo/core";
import { isOptimisticConflict } from "@hobo/core/eventstore";
import { isJsonObject, isJsonString } from "@hobo/core/json";
import { compareCodeUnits } from "@hobo/core/order";
import {
	type ParsedCapabilityDecision,
	parseCapabilityDecision,
} from "../_generated/cue/hobo/parse.js";
import type { CapabilityDecision } from "../_generated/cue/hobo/types.js";
import { providerApproved, providerRejected } from "../events.js";
import { samePrincipal } from "../orchestrator/ownership.js";
import type {
	OrganizationMember,
	OrganizationPermission,
	Organizations,
} from "../organizations/index.js";
import {
	providerRegistration,
	type RegistrableProvider,
	registeredCapabilityVersion,
} from "../registry/catalog.js";
import { collectStream } from "../store/index.js";
import { CapabilityReviewError } from "./errors.js";
import {
	type CapabilityReview,
	capabilityReviews,
	type ReviewedVersion,
} from "./history.js";

export interface CapabilityReviewsOptions {
	readonly store: Pick<DurableEventStore, "append" | "read">;
	readonly member: OrganizationMember;
	readonly organizations: Pick<Organizations, "get">;
	readonly builtIn: readonly string[];
}

export interface CapabilityReviews {
	list(organization: string): Promise<readonly CapabilityReview[]>;
	get(organization: string, providerId: string): Promise<CapabilityReview>;
	request(
		organization: string,
		provider: RegistrableProvider,
	): Promise<CapabilityReview>;
	approve(
		organization: string,
		decision: CapabilityDecision,
	): Promise<CapabilityReview>;
	reject(
		organization: string,
		decision: CapabilityDecision,
	): Promise<CapabilityReview>;
}

const COMMIT_ATTEMPTS = 32;

export function capabilityRegistryStream(
	tenant: string,
	organization: string,
): string {
	return `registry:${organization}:${tenant}`;
}

function reviewOf(
	reviews: ReadonlyMap<string, CapabilityReview>,
	providerId: string,
): CapabilityReview {
	const review = reviews.get(providerId);
	if (review === undefined)
		throw new CapabilityReviewError("not-found", "capability not found");
	return review;
}

function versionOf(
	{ latest, earlier }: CapabilityReview,
	version: string,
): ReviewedVersion {
	const held = [latest, ...earlier].find((entry) => entry.version === version);
	if (held === undefined)
		throw new CapabilityReviewError("not-found", "version not found");
	return held;
}

function requestFact(provider: RegistrableProvider): EventInput {
	const { fact, manifest } = providerRegistration(provider);
	const { capabilities, cost } = manifest;
	const terms = parseProviderTerms(capabilities.terms);
	if (!isJsonObject(fact.data)) return fact;
	return {
		...fact,
		data: {
			...fact.data,
			...(terms && { terms: { ...terms } }),
			...(isJsonString(cost.currency) && { currency: cost.currency }),
		},
	};
}

export function openCapabilityReviews({
	store,
	member: { tenant, principal },
	organizations,
	builtIn,
}: CapabilityReviewsOptions): CapabilityReviews {
	const reviewer = { kind: "user", id: principal } as const;

	async function read(
		organization: string,
		permission: OrganizationPermission,
	) {
		const { id } = await organizations.get(organization, permission);
		const stream = capabilityRegistryStream(tenant, id);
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

	async function commit(
		organization: string,
		providerId: string,
		permission: OrganizationPermission,
		decide: (
			reviews: ReadonlyMap<string, CapabilityReview>,
		) => EventInput | undefined,
	): Promise<CapabilityReview> {
		for (let attempt = 1; ; attempt += 1) {
			const { stream, events, reviews } = await read(organization, permission);
			const fact = decide(reviews);
			if (fact === undefined) return reviewOf(reviews, providerId);
			try {
				const { appended } = await store.append(stream, [fact], {
					expectedSeq: events.length,
					tenant,
					actor: reviewer,
				});
				return reviewOf(
					capabilityReviews([...events, ...appended]),
					providerId,
				);
			} catch (error) {
				if (!(error instanceof Error) || !isOptimisticConflict(error))
					throw error;
				if (attempt === COMMIT_ATTEMPTS)
					throw new CapabilityReviewError(
						"busy",
						"too many changes at once, so nothing was saved",
					);
			}
		}
	}

	function decided(
		organization: string,
		decision: ParsedCapabilityDecision,
		fact: (review: CapabilityReview, version: ReviewedVersion) => EventInput,
	) {
		const { providerId, version } = decision;
		let seen: ReviewedVersion | undefined;
		return commit(organization, providerId, "administer", (reviews) => {
			const review = reviewOf(reviews, providerId);
			const held = versionOf(review, version);
			if (
				seen !== undefined &&
				(seen.history.length !== held.history.length ||
					seen.state !== held.state)
			)
				throw new CapabilityReviewError(
					"version-changed",
					"the review changed during this decision, so review it again",
				);
			seen = held;
			return fact(review, held);
		});
	}

	return {
		async list(organization) {
			const { reviews } = await read(organization, "configure");
			return [...reviews.values()].sort((left, right) =>
				compareCodeUnits(left.providerId, right.providerId),
			);
		},
		async get(organization, providerId) {
			return reviewOf(
				(await read(organization, "configure")).reviews,
				providerId,
			);
		},
		async request(organization, provider) {
			const fact = requestFact(provider);
			const requested = registeredCapabilityVersion(fact.data);
			const providerId = requested?.definitions[0]?.providerId ?? provider.id;
			return commit(organization, providerId, "configure", (reviews) => {
				if (requested === undefined)
					throw new CapabilityReviewError(
						"nothing-to-review",
						"the manifest offers no capability",
					);
				if (builtIn.includes(providerId))
					throw new CapabilityReviewError(
						"built-in",
						"that provider is built in, so a manifest cannot replace it",
					);
				const latest = reviews.get(providerId)?.latest;
				return latest?.version === requested.version &&
					latest.state !== "rejected"
					? undefined
					: fact;
			});
		},
		async approve(organization, input) {
			const decision = parseCapabilityDecision(input);
			return decided(organization, decision, ({ latest }, reviewed) => {
				if (reviewed !== latest)
					throw new CapabilityReviewError(
						"version-changed",
						"a newer version was requested, so review that one",
					);
				if (reviewed.state !== "requested")
					throw new CapabilityReviewError(
						"already-decided",
						"this version is already decided",
					);
				if (
					reviewed.history.some(
						({ action, actor }) =>
							action === "requested" && samePrincipal(actor, reviewer),
					)
				)
					throw new CapabilityReviewError(
						"own-request",
						"another owner must approve your request",
					);
				return providerApproved({ ...decision });
			});
		},
		async reject(organization, input) {
			const decision = parseCapabilityDecision(input);
			return decided(organization, decision, (_review, { state }) => {
				if (state !== "requested" && state !== "approved")
					throw new CapabilityReviewError(
						state === "replaced" ? "version-changed" : "already-decided",
						"this version is no longer open to a decision",
					);
				return providerRejected(decision);
			});
		},
	};
}
