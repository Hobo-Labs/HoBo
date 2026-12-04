import type { Offer } from "./_generated/ci_pb.js";

const providers = new Set([
	"github",
	"blacksmith",
	"depot",
	"warpbuild",
	"kubernetes",
	"hobo-box-worker",
	"local",
	"dagger",
	"cloudflare",
	"vercel",
	"azure-devops",
	"agent37",
]);

export function isCiProvider(provider: string): boolean {
	return providers.has(provider);
}

type Payer = Pick<Offer, "provider" | "providerAccountId">;

export function hasCiPayer(payer: Payer): boolean {
	return (
		isCiProvider(payer.provider) && payer.providerAccountId.trim().length > 0
	);
}

export function hasUniqueCiOfferPayers(offers: readonly Offer[]): boolean {
	return (
		offers.every(hasCiPayer) &&
		new Set(offers.map(ciPayerId)).size === offers.length
	);
}

export type CiPayerId = `${string}:${string}`;

/** A provider kind contains no colon. Its native account ID is opaque. */
export function ciPayerId(account: Payer): CiPayerId {
	return `${account.provider}:${account.providerAccountId}`;
}
