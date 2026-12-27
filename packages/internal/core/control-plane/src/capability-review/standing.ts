import type { CapabilityReview } from "./history.js";

const REQUEST =
	"Ask an owner or operator to request a review under Capabilities in the hosted console.";

export function reviewRefusal(
	organization: string,
	providerId: string,
	version: string | undefined,
	review: CapabilityReview | undefined,
): string | undefined {
	if (version === undefined) {
		const versions = review ? [review.latest, ...review.earlier] : [];
		return versions.some(({ state }) => state === "approved")
			? undefined
			: versions
					.map((held) =>
						decisionRefusal(organization, providerId, held.version, review),
					)
					.find((refused) => refused !== undefined);
	}
	const refused = decisionRefusal(organization, providerId, version, review);
	if (refused !== undefined) return refused;
	if (review === undefined)
		return `${organization} has not reviewed ${providerId}, which was added to HoBo. ${REQUEST}`;
	const held = versionOf(review, version);
	switch (held?.state) {
		case "approved":
			return undefined;
		case "requested":
			return `${organization} has not decided on ${providerId} version ${version} yet.`;
		default:
			return `${organization} has not approved ${providerId} version ${version}. An approval covers one exact version, so this one needs a new review. ${REQUEST}`;
	}
}

export function decisionRefusal(
	organization: string,
	providerId: string,
	version: string,
	review: CapabilityReview | undefined,
): string | undefined {
	const held = review && versionOf(review, version);
	if (held === undefined || held.state === "approved") return undefined;
	const [last, before] = held.history
		.filter(({ action }) => action !== "requested")
		.reverse();
	if (last?.action !== "rejected") return undefined;
	const decision =
		before?.action === "approved"
			? "withdrew its approval of"
			: "does not allow";
	return `${organization} ${decision} ${providerId} version ${version}: ${(last.reason ?? "").replace(/[.!?]$/u, "")}.`;
}

function versionOf({ latest, earlier }: CapabilityReview, version: string) {
	return [latest, ...earlier].find((entry) => entry.version === version);
}
