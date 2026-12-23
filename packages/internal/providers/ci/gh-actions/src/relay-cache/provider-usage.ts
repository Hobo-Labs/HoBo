import { clone } from "@bufbuild/protobuf";
import {
	type Account,
	type ConfigurationState,
	ConfigurationStateSchema,
	monthStartMs,
	type Offer,
} from "@hobo/ci-core";
import { compareCiUsageInstants } from "@hobo/ci-core/store";

export type ProviderOfferSpend = Readonly<{
	observedAt: string;
	spentMicros: number;
	freeMinutesLeft?: number | undefined;
}>;

export interface ProviderUsagePort {
	observed(
		account: Account,
	): Promise<ReadonlyMap<string, ProviderOfferSpend> | undefined>;
}

export const NO_PROVIDER_USAGE: ProviderUsagePort = {
	observed: async () => undefined,
};

function isEarlierMonth(instant: string, than: string): boolean {
	return monthStartMs(Date.parse(instant)) < monthStartMs(Date.parse(than));
}

function isLater(instant: string, than: string): boolean {
	return compareCiUsageInstants(instant, than) === 1;
}

function isPriced(offer: Offer): boolean {
	return offer.priceMicrosPerMinute > 0 || offer.backend === "sandbox";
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

function measureOffer(offer: Offer, measured: ProviderOfferSpend): void {
	const { observedAt, spentMicros, freeMinutesLeft } = measured;
	if (!isLater(observedAt, offer.observedAt)) {
		offer.spentMicros = Math.max(offer.spentMicros, spentMicros);
		return;
	}
	const replaces =
		spentMicros >= offer.spentMicros ||
		isEarlierMonth(offer.observedAt, observedAt);
	if (replaces) offer.spentMicros = spentMicros;
	const allowanceMeasured =
		offer.sandboxAllowance === undefined &&
		(offer.freeMinutes === 0 || freeMinutesLeft !== undefined);
	if (freeMinutesLeft !== undefined)
		offer.freeMinutes = Math.min(offer.freeMinutes, freeMinutesLeft);
	if (replaces && allowanceMeasured && isLater(offer.validUntil, observedAt))
		offer.observedAt = observedAt;
}

function measureAccount(
	account: Account,
	measured: ReadonlyMap<string, ProviderOfferSpend>,
): void {
	for (const offer of account.offers) {
		const spend = measured.get(offer.id);
		if (spend) measureOffer(offer, spend);
	}
	const total = account.offers.reduce(
		(sum, offer) => sum + offer.spentMicros,
		0,
	);
	const priced = account.offers
		.filter(isPriced)
		.map((offer) => measured.get(offer.id)?.observedAt);
	const watermark = earliestOf(priced);
	const previous = account.usageObservedAt;
	const complete =
		watermark !== undefined && (!previous || isLater(watermark, previous));
	const replaces =
		complete && previous !== "" && isEarlierMonth(previous, watermark);
	if (complete && (replaces || total >= account.spentMicros))
		account.usageObservedAt = watermark;
	account.spentMicros = replaces ? total : Math.max(account.spentMicros, total);
}

export async function withProviderUsage(
	configured: ConfigurationState,
	usage: ProviderUsagePort,
): Promise<ConfigurationState> {
	const accounts = configured.configuration?.accounts ?? [];
	const observed = await Promise.all(
		accounts.map(async (account) => ({
			id: account.id,
			spend: await usage.observed(account),
		})),
	);
	const measured = new Map(
		observed.flatMap(({ id, spend }) =>
			spend && spend.size > 0 ? [[id, spend] as const] : [],
		),
	);
	if (measured.size === 0) return configured;
	const state = clone(ConfigurationStateSchema, configured);
	for (const account of state.configuration?.accounts ?? []) {
		const spend = measured.get(account.id);
		if (spend) measureAccount(account, spend);
	}
	return state;
}
