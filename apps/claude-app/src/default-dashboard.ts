export const DEFAULT_DASHBOARD = [
	'root = Dashboard("HoBo operations", [health, incidents, releases, slo, alerts, logs, usage, budget])',
	'health = Widget("health", "status", "monitoring-health", "Service health", 2)',
	'incidents = Widget("incidents", "table", "monitoring-incidents", "Open incidents", 2)',
	'releases = Widget("releases", "table", "monitoring-releases", "Deployments", 2)',
	'slo = Widget("slo", "timeseries", "monitoring-slo", "Service levels", 2)',
	'alerts = Widget("alerts", "count", "monitoring-alerts", "Alerts", 1)',
	'logs = Widget("logs", "log", "monitoring-logs", "Logs", 3)',
	'usage = Widget("usage", "timeseries", "agent-usage", "Agent usage", 2)',
	'budget = Widget("budget", "status", "governance-budget", "Budget", 2)',
].join("\n");
