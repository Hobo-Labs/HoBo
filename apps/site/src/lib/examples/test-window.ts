import { LIVE_RUN_WINDOW_MS } from "@hobo/core/execution-evidence";

export function testWindow(checked: string, now: number) {
	const start = Date.parse(checked);
	if (
		!Number.isFinite(start) ||
		new Date(start).toISOString().slice(0, 10) !== checked
	)
		return false;
	return start <= now && now < start + LIVE_RUN_WINDOW_MS;
}
