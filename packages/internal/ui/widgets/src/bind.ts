import type { ParsedDashboard } from "./_generated/cue/dashboard_widgets/parse.js";

export type DashboardBinding =
	| Readonly<{ ok: true; dashboard: ParsedDashboard }>
	| Readonly<{ ok: false; unavailable: readonly string[] }>;

export function bindDashboard(
	dashboard: ParsedDashboard,
	servedTools: Iterable<string>,
	actionTools: Iterable<string> = servedTools,
): DashboardBinding {
	const sources = new Set(servedTools);
	const actions = new Set(actionTools);
	const unavailable = [
		...new Set([
			...dashboard.widgets
				.map((widget) => widget.source)
				.filter((source) => !sources.has(source)),
			...(dashboard.actions ?? [])
				.map((action) => action.tool)
				.filter((tool) => !actions.has(tool)),
		]),
	];
	return unavailable.length === 0
		? { ok: true, dashboard }
		: { ok: false, unavailable };
}
