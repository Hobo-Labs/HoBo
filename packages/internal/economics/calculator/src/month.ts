function monthDays(year: bigint, month: number) {
	const leap = year % 4n === 0n && (year % 100n !== 0n || year % 400n === 0n);
	return month === 2
		? leap
			? 29n
			: 28n
		: month === 4 || month === 6 || month === 9 || month === 11
			? 30n
			: 31n;
}

export function utcBillingMonth(nowMs: number) {
	if (!Number.isSafeInteger(nowMs) || nowMs < 0)
		throw new RangeError("invalid billing instant");
	const now = BigInt(nowMs);
	const span = 146097n * 86400000n;
	const cycle = now / span;
	let left = cycle * span;
	let year = 1970n + 400n * cycle;
	let month = 1;
	for (;;) {
		const right = left + monthDays(year, month) * 86400000n;
		if (now < right)
			return {
				id: `${year}-${String(month).padStart(2, "0")}`,
				startsAtMs: Number(left),
				endsAtMs: Number(right),
			};
		left = right;
		if (month === 12) {
			month = 1;
			year += 1n;
		} else month += 1;
	}
}

export function isBillingDay(value: string): boolean {
	// oxlint-disable-next-line anti-slop/no-runtime-typeof
	if (typeof value !== "string") return false;
	if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)) return false;
	const year = BigInt(value.slice(0, 4));
	const month = Number(value.slice(5, 7));
	const day = BigInt(value.slice(8, 10));
	return (
		month >= 1 && month <= 12 && day >= 1n && day <= monthDays(year, month)
	);
}
