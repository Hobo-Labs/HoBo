import { hasCiPayer, type Offer } from "@hobo/ci-core";

const GITHUB_STANDARD_LABELS: ReadonlySet<string> = new Set([
	"ubuntu-latest",
	"ubuntu-24.04",
	"ubuntu-22.04",
]);

export function isGithubStandardLabel(label: string): boolean {
	return GITHUB_STANDARD_LABELS.has(label);
}

export function hostedOfferLabel(label: string): string {
	return label.replace(/^runs-on=[^/]*\/runner=/, "runs-on-");
}

export function enabledLabelOffer(
	offers: readonly Offer[],
	provider: string,
	label: string,
): Offer | undefined {
	return offers.find(
		(offer) =>
			offer.enabled &&
			offer.backend === "gh-actions" &&
			offer.provider === provider &&
			offer.runsOn === label &&
			hasCiPayer(offer),
	);
}
