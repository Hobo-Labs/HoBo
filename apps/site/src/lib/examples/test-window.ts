const day = 86_400_000;
const windowDays = 30;

export function testWindow(checked: string, now: number) {
	const start = Date.parse(checked);
	if (
		!Number.isFinite(start) ||
		new Date(start).toISOString().slice(0, 10) !== checked
	)
		return false;
	return start <= now && now < start + windowDays * day;
}
