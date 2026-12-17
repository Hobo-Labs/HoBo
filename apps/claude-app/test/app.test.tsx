// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import {
	ConnectHint,
	DEFAULT_DASHBOARD,
	defaultDashboard,
	HoboApp,
	type ObservationWatcher,
	type WatchEvent,
} from "../src/index.js";

afterEach(cleanup);

const program = `root = Dashboard("HoBo operations", [health])
health = Widget("health", "status", "monitoring-health", "Service health", 2)`;

function watcher(
	answers: Readonly<Record<string, WatchEvent>>,
): ObservationWatcher {
	return {
		watchTool(server, _tool, _input, handler) {
			const answer = answers[server];
			if (answer) queueMicrotask(() => handler(answer));
			return () => {};
		},
	};
}

it("falls back to the hosted connector and shows its page", async () => {
	render(
		<HoboApp
			mcp={watcher({
				"host:hobo-monitor": {
					type: "error",
					error: { code: "not_in_manifest" },
				},
				"host:hobo": {
					type: "error",
					error: { code: "server_not_connected" },
				},
				"HoBo CI": {
					type: "data",
					result: {
						payload: {
							schemaVersion: "hobo.observations/v1",
							source: "monitoring-health",
							rows: [
								{
									seq: 1,
									observedAtMs: 1000,
									evidence: "c".repeat(64),
									state: "healthy",
									metric: "health",
								},
							],
							complete: true,
						},
					},
				},
			})}
			servedTools={["monitoring-health"]}
			program={program}
		/>,
	);
	expect(await screen.findByText("Reading HoBo CI")).toBeTruthy();
	expect(screen.getByRole("heading", { name: "HoBo operations" })).toBeTruthy();
	expect(screen.getByText("1 healthy")).toBeTruthy();
});

it("lists the problems when no served tool backs a widget", () => {
	render(<HoboApp mcp={watcher({})} servedTools={[]} program={program} />);
	expect(screen.getByText("unavailable: monitoring-health")).toBeTruthy();
});

it("tells the viewer how to connect when Claude offers no connectors", () => {
	render(<ConnectHint />);
	expect(screen.getByRole("heading", { name: "Connect HoBo" })).toBeTruthy();
});

it("keeps the whole default dashboard when no default tool is served", () => {
	expect(defaultDashboard([])).toBe(DEFAULT_DASHBOARD);
	expect(defaultDashboard(["monitoring-alerts"])).toBe(
		`root = Dashboard("HoBo operations", [alerts])
alerts = Widget("alerts", "count", "monitoring-alerts", "Alerts", 1)`,
	);
});
