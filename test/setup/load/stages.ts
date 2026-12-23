export type StageName = "peak" | "burst" | "soak" | "recovery";

export interface LoadStage {
	readonly name: StageName;
	readonly seconds: number;
	readonly factor: number;
}

export interface FaultWindow {
	readonly from: number;
	readonly until: number;
}

export function loadStages(seconds: Readonly<Record<StageName, number>>) {
	return [
		{ name: "peak", seconds: seconds.peak, factor: 1 },
		{ name: "burst", seconds: seconds.burst, factor: 2 },
		{ name: "soak", seconds: seconds.soak, factor: 1 },
		{ name: "recovery", seconds: seconds.recovery, factor: 0.5 },
	] satisfies LoadStage[];
}

export function stageBounds(stages: readonly LoadStage[]): FaultWindow[] {
	let from = 0;
	return stages.map((stage) => {
		const until = from + Math.round(stage.seconds * 1000);
		const bounds = { from, until };
		from = until;
		return bounds;
	});
}

export function seededRandom(seed: number) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let mixed = Math.imul(state ^ (state >>> 15), state | 1);
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
	};
}

export function summarize(values: readonly number[]) {
	const sorted = [...values].sort((a, b) => a - b);
	function rank(fraction: number) {
		const value = sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)];
		return value === undefined ? null : Math.round(value * 1000) / 1000;
	}
	return {
		samples: sorted.length,
		p50: rank(0.5),
		p95: rank(0.95),
		p99: rank(0.99),
		max: rank(1),
	};
}
