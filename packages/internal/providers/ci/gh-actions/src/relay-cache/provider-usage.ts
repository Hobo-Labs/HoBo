import { clone } from "@bufbuild/protobuf";
import {
	type Account,
	AccountSchema,
	ciPayerId,
	monthStartMs,
	type Offer,
} from "@hobo/ci-core";
import { compareCiUsageInstants } from "@hobo/ci-core/store";
import { z } from "zod";

export type ProviderOfferSpend = Readonly<{
	coveredThrough: string;
	monthSpentMicros: number;
}>;

export interface ProviderUsagePort {
	observed(
		account: Account,
	): Promise<ReadonlyMap<string, ProviderOfferSpend> | undefined>;
}

export const NO_PROVIDER_USAGE: ProviderUsagePort = {
	observed: async () => undefined,
};

function monthOf(instant: string): number {
	return monthStartMs(Date.parse(instant));
}

function isLater(instant: string, than: string): boolean {
	return compareCiUsageInstants(instant, than) === 1;
}

const freeCommercialTermsSchema = z.object({
	rates: z.array(
		z.intersection(
			z.union([
				z.object({ priceMicrosPerMinute: z.literal(0) }),
				z.object({ discountBps: z.literal(10_000) }),
			]),
			z.object({ platformFeeMicrosPerMinute: z.literal(0).optional() }),
		),
	),
});

export function isPricedOffer(offer: Offer): boolean {
	return (
		offer.priceMicrosPerMinute > 0 ||
		offer.backend === "sandbox" ||
		(offer.commercialTerms !== undefined &&
			!freeCommercialTermsSchema.safeParse(offer.commercialTerms).success)
	);
}

function earliestOf(
	instants: readonly (string | undefined)[],
): string | undefined {
	let earliest: string | undefined;
	for (const instant of instants) {
		if (instant === undefined) return undefined;
		if (earliest === undefined || isLater(earliest, instant))
			earliest = instant;
	}
	return earliest;
}

function isBehindConfigured(
	offer: Offer,
	{ coveredThrough, monthSpentMicros }: ProviderOfferSpend,
): boolean {
	return (
		monthSpentMicros < offer.spentMicros &&
		monthOf(offer.observedAt) === monthOf(coveredThrough)
	);
}

export const NOTHING_REPORTED: ReadonlyMap<string, number> = new Map();

export function reportedThisMonth(
	account: Account,
	readings: ReadonlyMap<string, ProviderOfferSpend> | undefined,
	nowMs: number,
): ReadonlyMap<string, number> {
	const month = monthStartMs(nowMs);
	const reported = new Map<string, number>();
	for (const offer of account.offers) {
		const reading = readings?.get(offer.id);
		if (
			reading &&
			Date.parse(reading.coveredThrough) === month &&
			monthOf(offer.observedAt) <= month &&
			!isBehindConfigured(offer, reading)
		)
			reported.set(ciPayerId(offer), reading.monthSpentMicros);
	}
	const total = [...reported.values()].reduce((sum, value) => sum + value, 0);
	const isAccountAhead =
		account.usageObservedAt !== "" &&
		monthOf(account.usageObservedAt) === month &&
		account.spentMicros > total;
	return isAccountAhead ? NOTHING_REPORTED : reported;
}

function measureOffer(offer: Offer, measured: ProviderOfferSpend): void {
	const { coveredThrough, monthSpentMicros } = measured;
	if (isBehindConfigured(offer, measured)) return;
	offer.spentMicros = monthSpentMicros;
	if (
		offer.freeMinutes === 0 &&
		offer.sandboxAllowance === undefined &&
		isLater(coveredThrough, offer.observedAt) &&
		isLater(offer.validUntil, coveredThrough)
	)
		offer.observedAt = coveredThrough;
}

function measureAccount(
	account: Account,
	measured: ReadonlyMap<string, ProviderOfferSpend>,
	routable: ReadonlySet<string>,
): Account {
	const month = Math.max(
		...[...measured.values()].map((spend) => monthOf(spend.coveredThrough)),
	);
	const readingOf = (offer: Offer) => {
		const spend = measured.get(offer.id);
		return spend &&
			monthOf(spend.coveredThrough) === month &&
			monthOf(offer.observedAt) <= month
			? spend
			: undefined;
	};
	const watermark = earliestOf(
		account.offers
			.filter((offer) => routable.has(offer.id) && isPricedOffer(offer))
			.map((offer) => readingOf(offer)?.coveredThrough),
	);
	const next = clone(AccountSchema, account);
	let total = 0;
	for (const [index, offer] of next.offers.entries()) {
		const spend = readingOf(account.offers[index] ?? offer);
		const counts = spend !== undefined || monthOf(offer.observedAt) === month;
		if (spend) measureOffer(offer, spend);
		if (counts) total += offer.spentMicros;
	}
	const previous = account.usageObservedAt;
	if (previous && monthOf(previous) > month) return next;
	const replaces =
		watermark !== undefined && previous !== "" && monthOf(previous) < month;
	if (
		watermark !== undefined &&
		(!previous || isLater(watermark, previous)) &&
		(replaces || total >= account.spentMicros)
	)
		next.usageObservedAt = watermark;
	next.spentMicros = replaces ? total : Math.max(account.spentMicros, total);
	return next;
}

export async function withProviderUsage(
	account: Account,
	usage: ProviderUsagePort,
	routable: ReadonlySet<string>,
	onUnavailable: () => void = () => undefined,
): Promise<Account> {
	const measured = await usage.observed(account).catch(() => {
		onUnavailable();
		return undefined;
	});
	return measured?.size ? measureAccount(account, measured, routable) : account;
}
