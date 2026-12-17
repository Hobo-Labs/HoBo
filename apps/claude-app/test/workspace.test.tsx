// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
	type DesktopBridge,
	type ObservationWatcher,
	type PinStore,
	type Sampler,
	Workspace,
} from "../src/index.js";

afterEach(cleanup);

const defaultTools = [
	"monitoring-health",
	"monitoring-incidents",
	"monitoring-releases",
	"monitoring-slo",
	"monitoring-alerts",
	"monitoring-logs",
	"agent-usage",
	"governance-budget",
];

const quiet: ObservationWatcher = { watchTool: () => () => {} };

const composed = `root = Dashboard("Deploys", [releases])
releases = Widget("releases", "table", "monitoring-releases", "Deployments", 2)`;

function memoryStore() {
	const docs = new Map<string, unknown>();
	const store: PinStore = {
		collection: (path) => ({
			get: async () => ({
				docs: [...docs]
					.filter(([key]) => key.startsWith(`${path}/`))
					.map(([, value]) => ({ data: () => value })),
			}),
		}),
		doc: (path) => ({
			set: async (record) => {
				docs.set(path, record);
			},
			delete: async () => {
				docs.delete(path);
			},
		}),
	};
	return { store, docs };
}

it("composes a dashboard on request, pins it and replays it", async () => {
	const sample = vi.fn<Sampler>(async () => ({
		text: composed,
		truncated: false,
	}));
	const { store, docs } = memoryStore();
	render(
		<Workspace
			mcp={quiet}
			servedTools={defaultTools}
			sample={sample}
			pins={{ db: store, userId: "u_viewer" }}
			now={() => 1765990000000}
		/>,
	);
	expect(sample).not.toHaveBeenCalled();
	fireEvent.change(screen.getByLabelText("Ask for a dashboard"), {
		target: { value: "Show deployments" },
	});
	fireEvent.click(screen.getByRole("button", { name: "Compose" }));
	expect(await screen.findByRole("heading", { name: "Deploys" })).toBeTruthy();
	expect(sample.mock.calls[0]?.[0]).toContain("monitoring-releases");
	fireEvent.click(screen.getByRole("button", { name: "Pin this dashboard" }));
	const pinned = await screen.findByRole("button", { name: "Deploys" });
	expect([...docs.keys()]).toEqual([
		"data/users/u_viewer/lists/dashboards/deploys-1765990000000",
	]);
	fireEvent.click(screen.getByRole("button", { name: "HoBo operations" }));
	expect(
		await screen.findByRole("heading", { name: "HoBo operations" }),
	).toBeTruthy();
	fireEvent.click(pinned);
	expect(await screen.findByRole("heading", { name: "Deploys" })).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: "Unpin Deploys" }));
	await vi.waitFor(() => expect(docs.size).toBe(0));
});

it("shows why a composed layout was refused and keeps the dashboard", async () => {
	const sample: Sampler = async () => ({
		text: 'root = Dashboard("Secrets", [v])\nv = Widget("v", "table", "monitoring-secrets", "Secrets", 2)',
		truncated: false,
	});
	render(
		<Workspace
			mcp={quiet}
			servedTools={["monitoring-releases"]}
			sample={sample}
		/>,
	);
	fireEvent.change(screen.getByLabelText("Ask for a dashboard"), {
		target: { value: "Show secrets" },
	});
	fireEvent.click(screen.getByRole("button", { name: "Compose" }));
	expect(
		await screen.findByText("unavailable: monitoring-secrets"),
	).toBeTruthy();
	expect(screen.queryByRole("button", { name: "Pin this dashboard" })).toBe(
		null,
	);
});

it("hides composing once the viewer declines Claude", async () => {
	const sample: Sampler = () => Promise.reject({ code: "not_granted" });
	render(<Workspace mcp={quiet} servedTools={[]} sample={sample} />);
	fireEvent.change(screen.getByLabelText("Ask for a dashboard"), {
		target: { value: "Anything" },
	});
	fireEvent.click(screen.getByRole("button", { name: "Compose" }));
	await vi.waitFor(() =>
		expect(screen.queryByLabelText("Ask for a dashboard")).toBe(null),
	);
});

it("asks for menu bar and alert access on a click, then sets the tray", async () => {
	const tray = vi.fn(async () => true);
	const request = vi.fn(async () => ({
		notifications: "granted" as const,
		"menu-bar": "granted" as const,
	}));
	const desktop: DesktopBridge = {
		permissions: { state: async () => "prompt", request },
		tray: { set: tray },
		notification: { show: async () => {} },
		window: { show: async () => {} },
	};
	render(
		<Workspace mcp={quiet} servedTools={defaultTools} desktop={desktop} />,
	);
	const ask = await screen.findByRole("button", {
		name: "Show deploy health in the menu bar and alert me",
	});
	expect(tray).not.toHaveBeenCalled();
	fireEvent.click(ask);
	await vi.waitFor(() => expect(tray).toHaveBeenCalled());
	expect(request).toHaveBeenCalledWith(["notifications", "menu-bar"]);
	expect(tray.mock.calls[0]).toBeDefined();
});

it("shows the default widgets whose tools are served and drops the rest", () => {
	render(
		<Workspace
			mcp={quiet}
			servedTools={["monitoring-health", "monitoring-releases"]}
		/>,
	);
	expect(screen.getByRole("heading", { name: "Service health" })).toBeTruthy();
	expect(screen.getByRole("heading", { name: "Deployments" })).toBeTruthy();
	expect(screen.queryByRole("heading", { name: "Budget" })).toBeNull();
	expect(screen.queryByText("This dashboard cannot be shown")).toBeNull();
});
