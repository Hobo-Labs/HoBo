const WIDGETS = [
	["health", "status", "monitoring-health", "Service health", 2],
	["incidents", "table", "monitoring-incidents", "Open incidents", 2],
	["releases", "table", "monitoring-releases", "Deployments", 2],
	["slo", "timeseries", "monitoring-slo", "Service levels", 2],
	["alerts", "count", "monitoring-alerts", "Alerts", 1],
	["logs", "log", "monitoring-logs", "Logs", 3],
	["usage", "timeseries", "agent-usage", "Agent usage", 2],
	["budget", "status", "governance-budget", "Budget", 2],
] as const;

function program(widgets: readonly (typeof WIDGETS)[number][]): string {
	return [
		`root = Dashboard("HoBo operations", [${widgets.map(([id]) => id).join(", ")}])`,
		...widgets.map(
			([id, kind, source, title, span]) =>
				`${id} = Widget("${id}", "${kind}", "${source}", "${title}", ${span})`,
		),
	].join("\n");
}

export const DEFAULT_DASHBOARD = program(WIDGETS);

export function defaultDashboard(servedTools: Iterable<string>): string {
	const served = new Set(servedTools);
	const kept = WIDGETS.filter(([, , source]) => served.has(source));
	return kept.length > 0 ? program(kept) : DEFAULT_DASHBOARD;
}
