import { create, fromJsonString, toJsonString } from "@bufbuild/protobuf";
import {
	type Account,
	type Configuration,
	monthStartMs,
	type Offer,
} from "@hobo/ci-core";
import { GithubMinutesReader } from "@hobo/ci-gh-actions";
import {
	PROVIDER_USAGE_SYNC_INTERVAL_MS,
	PROVIDER_USAGE_TIMEOUT_MS,
	VERCEL_API_ORIGIN,
	VercelSandboxUsageReader,
} from "@hobo/ci-gh-actions/provider-usage";
import {
	type ProviderOfferSpend,
	type ProviderUsagePort,
	RELAY_TTL,
	relayCacheKeys,
} from "@hobo/ci-gh-actions/relay-cache";
import type { EphemeralKey, EphemeralStatePort } from "@hobo-labs/core";
import {
	type RelayProviderSpend,
	RelayProviderSpendSchema,
} from "./_generated/provider_spend_pb.js";

const MEMO_MS = 60_000;
const GITHUB_API = "https://api.github.com";

export const PROVIDER_SPEND_WAIT_MS = 5_000;

export async function settledWithin(
	work: Promise<void>,
	waitMs: number,
): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	const waited = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, waitMs);
	});
	try {
		await Promise.race([work, waited]);
	} finally {
		clearTimeout(timer);
	}
}

export type ProviderSpendLog = (
	line: Readonly<{ event: string; provider: string }>,
) => void;

export type CacheProviderSpendOptions = Readonly<{
	state: EphemeralStatePort;
	environment: string;
	current: () => Promise<
		Readonly<{
			configuration: Configuration | undefined;
			vercelToken: string | undefined;
		}>
	>;
	installationToken: (installationId: number) => Promise<string>;
	fetch: typeof fetch;
	now: () => number;
	log: ProviderSpendLog;
}>;

type SpendRecord = Readonly<{
	key: EphemeralKey;
	provider: string;
}>;

type Payer = SpendRecord &
	Readonly<{
		read: () => Promise<ProviderOfferSpend | undefined>;
	}>;

type Memo = Readonly<{
	atMs: number;
	spend: Promise<RelayProviderSpend | undefined>;
}>;

function micros(usd: number): number {
	return Math.ceil(usd * 1_000_000);
}

function parseSpend(json: string): RelayProviderSpend | undefined {
	try {
		const spend = fromJsonString(RelayProviderSpendSchema, json);
		return Number.isFinite(Date.parse(spend.coveredThrough)) &&
			Number.isFinite(spend.monthSpentMicros) &&
			spend.monthSpentMicros >= 0
			? spend
			: undefined;
	} catch {
		return undefined;
	}
}

export class CacheProviderSpend implements ProviderUsagePort {
	private readonly keys: ReturnType<typeof relayCacheKeys>;
	private readonly fetch: typeof fetch;
	private readonly memo = new Map<string, Memo>();

	constructor(private readonly options: CacheProviderSpendOptions) {
		this.keys = relayCacheKeys(options.environment);
		this.fetch = (input, init) =>
			options.fetch(input, {
				...init,
				signal: init?.signal ?? AbortSignal.timeout(PROVIDER_USAGE_TIMEOUT_MS),
			});
	}

	async observed(
		account: Account,
	): Promise<ReadonlyMap<string, ProviderOfferSpend>> {
		const month = monthStartMs(this.options.now());
		const readings = await Promise.all(
			account.offers.map(async (offer) => {
				const record = this.recordOf(offer);
				const spend = record && (await this.remembered(record));
				return [offer.id, spend] as const;
			}),
		);
		return new Map(
			readings.flatMap(([id, spend]) =>
				spend && monthStartMs(Date.parse(spend.coveredThrough)) === month
					? [[id, spend] as const]
					: [],
			),
		);
	}

	async refresh(): Promise<void> {
		const current = await this.options.current().catch(() => undefined);
		if (!current) return this.unmeasured({ provider: "all" });
		const { configuration, vercelToken } = current;
		const payers = new Map<string, Payer>();
		for (const account of configuration?.accounts ?? [])
			for (const offer of account.offers) {
				const payer = this.payer(offer, account.id, configuration, vercelToken);
				if (payer) payers.set(payer.key, payer);
			}
		await Promise.all(
			[...payers.values()].map((payer) =>
				this.update(payer).catch(() => this.unmeasured(payer)),
			),
		);
	}

	private payer(
		offer: Offer,
		accountId: string,
		configuration: Configuration | undefined,
		vercelToken: string | undefined,
	): Payer | undefined {
		const record = this.recordOf(offer);
		if (!record) return undefined;
		const { providerAccountId } = offer;
		if (record.provider === "vercel")
			return vercelToken
				? {
						...record,
						read: () => this.vercel(providerAccountId, vercelToken),
					}
				: undefined;
		const installations = new Set(
			(configuration?.connections ?? [])
				.filter(
					(entry) =>
						entry.accountId === accountId &&
						entry.repository.split("/")[0]?.toLowerCase() ===
							providerAccountId.toLowerCase(),
				)
				.map((entry) => entry.installationId),
		);
		if (installations.size === 0) return undefined;
		return {
			...record,
			read: async () => {
				for (const installationId of installations) {
					const spend = await this.github(providerAccountId, installationId);
					if (spend) return spend;
				}
				return undefined;
			},
		};
	}

	private recordOf(offer: Offer): SpendRecord | undefined {
		const { provider, backend, providerAccountId } = offer;
		if (
			!(provider === "vercel" && backend === "sandbox") &&
			!(provider === "github" && backend === "gh-actions")
		)
			return undefined;
		try {
			const key = this.keys.providerSpend(provider, providerAccountId);
			return { key, provider };
		} catch {
			return undefined;
		}
	}

	private unmeasured({ provider }: Readonly<{ provider: string }>): void {
		this.options.log({ event: "hobo_ci_provider_spend_unmeasured", provider });
	}

	private remembered({
		key,
	}: SpendRecord): Promise<RelayProviderSpend | undefined> {
		const atMs = this.options.now();
		const kept = this.memo.get(key);
		if (kept && atMs - kept.atMs < MEMO_MS) return kept.spend;
		const spend = this.options.state
			.get(key)
			.then((entry) => entry && parseSpend(entry.value))
			.catch(() => {
				if (kept) this.memo.set(key, kept);
				else this.memo.delete(key);
				return kept?.spend;
			});
		this.memo.set(key, { atMs, spend });
		return spend;
	}

	private async update(payer: Payer): Promise<void> {
		const { state, now, log } = this.options;
		const { key, provider } = payer;
		const entry = await state.get(key);
		const kept = entry && parseSpend(entry.value);
		const atMs = now();
		if (
			kept &&
			atMs - kept.readAtMs < PROVIDER_USAGE_SYNC_INTERVAL_MS &&
			monthStartMs(Date.parse(kept.coveredThrough)) === monthStartMs(atMs)
		)
			return;
		const spend = await payer.read().catch(() => undefined);
		if (!spend) return this.unmeasured(payer);
		const record = create(RelayProviderSpendSchema, {
			...spend,
			readAtMs: atMs,
		});
		const value = toJsonString(RelayProviderSpendSchema, record);
		if (entry)
			await state.compareAndSet(
				key,
				entry.version,
				value,
				RELAY_TTL.providerSpend,
			);
		else await state.putIfAbsent(key, value, RELAY_TTL.providerSpend);
		this.memo.set(key, { atMs, spend: Promise.resolve(record) });
		log({ event: "hobo_ci_provider_spend_measured", provider });
	}

	private async vercel(
		teamId: string,
		token: string,
	): Promise<ProviderOfferSpend | undefined> {
		const endMs = this.options.now();
		const usage = await new VercelSandboxUsageReader({
			fetch: this.options.fetch,
			timeoutMs: PROVIDER_USAGE_TIMEOUT_MS,
			baseUrl: VERCEL_API_ORIGIN,
		}).usage({
			window: { startMs: monthStartMs(endMs), endMs },
			token,
			teamId,
		});
		return (
			usage && {
				coveredThrough: new Date(usage.coveredThroughMs).toISOString(),
				monthSpentMicros: micros(usage.spentUsd),
			}
		);
	}

	private async github(
		owner: string,
		installationId: number,
	): Promise<ProviderOfferSpend | undefined> {
		const atMs = this.options.now();
		const usd = await new GithubMinutesReader({
			fetch: this.fetch,
			baseUrl: GITHUB_API,
			token: () => this.options.installationToken(installationId),
			plan: undefined,
			recentMinutes: undefined,
			now: () => atMs,
			cacheMs: 0,
		}).billedUsd(owner);
		return usd === undefined
			? undefined
			: {
					coveredThrough: new Date(monthStartMs(atMs)).toISOString(),
					monthSpentMicros: micros(Math.max(0, usd)),
				};
	}
}
