export const RELAY_REPLACE_RETRY_MS = 60_000;

export type HeldRelay<Relay> = Readonly<{ relay: Relay; release(): void }>;

export type RelayHost<Relay> = Readonly<{
	hold(): Promise<HeldRelay<Relay>>;
}>;

export type RelayHostFailure = "stateless" | "replace" | "close";

export type RelayHostOptions<Relay, Config> = Readonly<{
	compose: () => Promise<Relay>;
	load: () => Promise<Config>;
	composedFor: (relay: Relay, config: Config) => boolean;
	close: (relay: Relay) => Promise<void>;
	nowMs: () => number;
	onFailure: (stage: RelayHostFailure, error: Error | undefined) => void;
}>;

type Serving<Relay> = { relay: Relay; holders: number; replaced: boolean };

const asError = <Thrown>(thrown: Thrown): Error | undefined =>
	thrown instanceof Error ? thrown : undefined;

export function createRelayHost<Relay, Config>(
	options: RelayHostOptions<Relay, Config>,
): RelayHost<Relay> {
	let serving: Serving<Relay> | undefined;
	let starting: Promise<Serving<Relay>> | undefined;
	let replacing: Promise<void> | undefined;
	let replaceAfterMs = Number.NEGATIVE_INFINITY;

	const compose = async (): Promise<Serving<Relay>> => ({
		relay: await options.compose(),
		holders: 0,
		replaced: false,
	});

	function start(): Promise<Serving<Relay>> {
		starting ??= compose()
			.then(
				(started) => {
					serving = started;
					return started;
				},
				(error) => {
					options.onFailure("stateless", asError(error));
					throw error;
				},
			)
			.finally(() => {
				starting = undefined;
			});
		return starting;
	}

	function closeWhenIdle({ relay, holders, replaced }: Serving<Relay>): void {
		if (!replaced || holders > 0) return;
		options.close(relay).catch((error) => {
			options.onFailure("close", asError(error));
		});
	}

	function take(current: Serving<Relay>): HeldRelay<Relay> {
		current.holders += 1;
		let held = true;
		return {
			relay: current.relay,
			release() {
				if (!held) return;
				held = false;
				current.holders -= 1;
				closeWhenIdle(current);
			},
		};
	}

	async function replace(current: Serving<Relay>): Promise<void> {
		try {
			serving = await compose();
			replaceAfterMs = Number.NEGATIVE_INFINITY;
			current.replaced = true;
			closeWhenIdle(current);
		} catch (error) {
			replaceAfterMs = options.nowMs() + RELAY_REPLACE_RETRY_MS;
			options.onFailure("replace", asError(error));
		}
	}

	async function followSettings(current: Serving<Relay>): Promise<void> {
		const config = await options.load().catch(() => undefined);
		if (!config || current !== serving) return;
		if (options.composedFor(current.relay, config)) return;
		if (!replacing && options.nowMs() < replaceAfterMs) return;
		replacing ??= replace(current).finally(() => {
			replacing = undefined;
		});
		await replacing;
	}

	return {
		async hold() {
			if (!serving) {
				const started = await start();
				return take(serving ?? started);
			}
			const current = serving;
			const held = take(current);
			await followSettings(current);
			if (serving === current) return held;
			const next = take(serving);
			held.release();
			return next;
		},
	};
}
