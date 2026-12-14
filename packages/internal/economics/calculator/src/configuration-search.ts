export type ConfigurationSearch<T> =
	| { status: "incomplete" | "infeasible" }
	| { status: "optimal"; cost: bigint; value: T };

export function searchConfigurations<T>(
	limit: number,
	evaluate: (
		choose: (count: number) => number,
	) => { cost: bigint; value: T } | undefined,
): ConfigurationSearch<T> {
	if (!Number.isSafeInteger(limit) || limit < 1)
		throw new RangeError("invalid configuration limit");
	const path: number[] = [];
	let best: ConfigurationSearch<T> = { status: "infeasible" };
	for (let visit = 0; visit < limit; visit++) {
		let depth = 0;
		let advance = -1;
		const candidate = evaluate((count) => {
			const index = path[depth] ?? 0;
			if (!Number.isSafeInteger(count) || index >= count)
				throw new RangeError("invalid configuration branch");
			path[depth] = index;
			if (index + 1 < count) advance = depth;
			depth++;
			return index;
		});
		if (depth !== path.length)
			throw new Error("configuration prefix changed during replay");
		if (
			candidate &&
			(best.status !== "optimal" || candidate.cost < best.cost)
		) {
			best = {
				status: "optimal",
				cost: candidate.cost,
				value: candidate.value,
			};
		}
		if (advance < 0) return best;
		path.length = advance + 1;
		path[advance] = (path[advance] ?? 0) + 1;
	}
	return { status: "incomplete" };
}
