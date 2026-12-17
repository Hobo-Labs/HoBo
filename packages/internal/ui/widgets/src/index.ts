import type { ParsedDashboard } from "./_generated/cue/dashboard_widgets/parse.js";

export {
	checkDashboard,
	checkWidget,
	type ParsedDashboard,
	type ParsedWidget,
	parseDashboard,
	parseWidget,
} from "./_generated/cue/dashboard_widgets/parse.js";
export type {
	Dashboard,
	Widget,
	WidgetKind,
} from "./_generated/cue/dashboard_widgets/types.js";

export type DashboardBinding =
	| Readonly<{ ok: true; dashboard: ParsedDashboard }>
	| Readonly<{ ok: false; unavailable: readonly string[] }>;

export function bindDashboard(
	dashboard: ParsedDashboard,
	servedTools: Iterable<string>,
): DashboardBinding {
	const served = new Set(servedTools);
	const unavailable = [
		...new Set(
			dashboard.widgets
				.map((widget) => widget.source)
				.filter((source) => !served.has(source)),
		),
	];
	return unavailable.length === 0
		? { ok: true, dashboard }
		: { ok: false, unavailable };
}
