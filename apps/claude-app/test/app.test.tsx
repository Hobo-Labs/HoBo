// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import {
	defaultDashboard,
	HoboApp,
	type ObservationWatcher,
	Setup,
	type WatchEvent,
} from "../src/index.js";

afterEach(cleanup);

const program = `root = Dashboard("Overview", [health])
health = Widget("health", "status", "monitoring-health", "Service health", 2)`;

const healthy: WatchEvent = {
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
};

function watcher(
	answers: Readonly<Record<string, WatchEvent>>,
	asked: string[] = [],
): ObservationWatcher {
	return {
		watchTool(server, _tool, _input, handler) {
			asked.push(server);
			const answer = answers[server];
			if (answer) queueMicrotask(() => handler(answer));
			return () => {};
		},
	};
}

it("reads the local monitor only and shows its page", async () => {
	const asked: string[] = [];
	render(
		<HoboApp
			mcp={watcher({ "host:hobo-monitor": healthy }, asked)}
			servedTools={["monitoring-health"]}
			program={program}
		/>,
	);
	expect(await screen.findByText("1 healthy")).toBeTruthy();
	expect(screen.getByRole("heading", { name: "Overview" })).toBeTruthy();
	expect(screen.queryByRole("status")).toBeNull();
	expect(asked).toEqual(["host:hobo-monitor"]);
});

it("redraws a widget in place when its next page arrives", async () => {
	let send: ((event: WatchEvent) => void) | undefined;
	const mcp: ObservationWatcher = {
		watchTool(_server, _tool, _input, handler) {
			send = handler;
			return () => {};
		},
	};
	render(
		<HoboApp mcp={mcp} servedTools={["monitoring-health"]} program={program} />,
	);
	const title = await screen.findByRole("heading", { name: "Overview" });
	send?.(healthy);
	expect(await screen.findByText("1 healthy")).toBeTruthy();
	expect(screen.getByRole("heading", { name: "Overview" })).toBe(title);
});

it("shows how to connect when the monitor is not running, and checks again", async () => {
	const offline: WatchEvent = {
		type: "error",
		error: { code: "server_not_connected" },
	};
	const asked: string[] = [];
	render(
		<HoboApp
			mcp={watcher({ "host:hobo-monitor": offline }, asked)}
			servedTools={["monitoring-health"]}
			program={program}
		/>,
	);
	fireEvent.click(await screen.findByRole("button", { name: "Check again" }));
	expect(asked).toEqual(["host:hobo-monitor", "host:hobo-monitor"]);
});

it("says once that the page is not allowed to read", async () => {
	render(
		<HoboApp
			mcp={watcher({
				"host:hobo-monitor": { type: "error", error: { code: "not_granted" } },
			})}
			servedTools={["monitoring-health"]}
			program={program}
		/>,
	);
	expect((await screen.findByRole("status")).textContent).toContain(
		"not allowed to read HoBo Monitor",
	);
});

it("says what to do when no served tool backs a widget, with the problems folded", () => {
	render(<HoboApp mcp={watcher({})} servedTools={[]} program={program} />);
	expect(
		screen.getByText(
			"It reads or acts through tools that this HoBo does not serve now. Unpin it and ask for the dashboard again.",
		),
	).toBeTruthy();
	expect(screen.getByText("What HoBo refused").tagName).toBe("SUMMARY");
	expect(screen.getByText("unavailable: monitoring-health")).toBeTruthy();
});

it("asks for the desktop app when Claude offers no connectors", () => {
	render(<Setup reason="no-mcp" />);
	expect(
		screen.getByRole("heading", { name: "Open HoBo in Claude Desktop" }),
	).toBeTruthy();
	expect(screen.queryByRole("button")).toBeNull();
});

it("keeps only the widgets whose tools are served", () => {
	expect(defaultDashboard([])).toBeUndefined();
	expect(defaultDashboard(["monitoring-health", "deploy"])).toBe(
		`root = Dashboard("Overview", [health])
health = Widget("health", "status", "monitoring-health", "Service health", 1)`,
	);
});
