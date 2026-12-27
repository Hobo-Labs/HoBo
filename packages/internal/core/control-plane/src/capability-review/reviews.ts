import type { DurableEventStore, EventInput } from "@hobo/core";
import { isOptimisticConflict } from "@hobo/core/eventstore";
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
	type CapabilityVersion,
	capabilityVersionFact,
	type RegistrableProvider,
	registeredCapabilityVersion,
	registerProviderFact,
} from "../registry/catalog.js";
import { CapabilityReviewError } from "./errors.js";
import {
	type CapabilityReview,
	capabilityReviews,
	type ReviewedVersion,
} from "./history.js";
import { readCapabilityReviews } from "./journal.js";

export interface CapabilityReviewsOptions {
	readonly store: Pick<DurableEventStore, "append" | "read">;
	readonly member: OrganizationMember;
	readonly organizations: Pick<Organizations, "get">;
	readonly builtIn: readonly string[];
	readonly installed?: () => Promise<ReadonlyMap<string, CapabilityVersion>>;
}

export interface CapabilityReviews {
	list(organization: string): Promise<readonly CapabilityReview[]>;
	get(organization: string, providerId: string): Promise<CapabilityReview>;
	request(
		organization: string,
		provider: RegistrableProvider,
	): Promise<CapabilityReview>;
	installed(organization: string): Promise<readonly CapabilityVersion[]>;
	requestInstalled(
		organization: string,
		decision: Pick<CapabilityDecision, "providerId" | "version">,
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

export function openCapabilityReviews({
	store,
	member: { tenant, principal },
	organizations,
	builtIn,
	installed = async () => new Map(),
}: CapabilityReviewsOptions): CapabilityReviews {
	const reviewer = { kind: "user", id: principal } as const;

	async function read(
		organization: string,
		permission: OrganizationPermission,
	) {
		const { id } = await organizations.get(organization, permission);
		return readCapabilityReviews(store, tenant, id);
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

	function requested(organization: string, fact: EventInput) {
		const version = registeredCapabilityVersion(fact.data);
		const providerId = version?.definitions[0]?.providerId ?? "";
		return commit(organization, providerId, "configure", (reviews) => {
			if (version === undefined)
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
			return latest?.version === version.version && latest.state !== "rejected"
				? undefined
				: fact;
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
			return requested(organization, registerProviderFact(provider));
		},
		async installed(organization) {
			const { reviews } = await read(organization, "configure");
			return [...(await installed())]
				.filter(([id, { version }]) => {
					const review = reviews.get(id);
					const held =
						review &&
						[review.latest, ...review.earlier].find(
							(entry) => entry.version === version,
						);
					return (
						!builtIn.includes(id) &&
						held?.state !== "approved" &&
						held?.state !== "requested"
					);
				})
				.map(([, version]) => version)
				.sort((left, right) =>
					compareCodeUnits(
						left.definitions[0]?.providerId ?? "",
						right.definitions[0]?.providerId ?? "",
					),
				);
		},
		async requestInstalled(organization, { providerId, version }) {
			await read(organization, "configure");
			const held = (await installed()).get(providerId);
			if (held === undefined)
				throw new CapabilityReviewError("not-found", "provider not installed");
			if (held.version !== version)
				throw new CapabilityReviewError(
					"version-changed",
					"another version is installed now, so request that one",
				);
			return requested(organization, capabilityVersionFact(held));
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
