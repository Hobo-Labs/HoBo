// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CommandCaller } from "../src/command-run.js";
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
	"deploy",
];

function openComposer() {
	fireEvent.click(screen.getByRole("button", { name: "New dashboard" }));
}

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
	expect(screen.queryByRole("navigation", { name: "Dashboards" })).toBeNull();
	openComposer();
	fireEvent.change(screen.getByLabelText("Ask for a dashboard"), {
		target: { value: "Show deployments" },
	});
	fireEvent.click(screen.getByRole("button", { name: "Compose" }));
	expect(await screen.findByRole("heading", { name: "Deploys" })).toBeTruthy();
	expect(sample.mock.calls[0]?.[0]).toContain("monitoring-releases");
	expect(screen.queryByLabelText("Ask for a dashboard")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Pin" }));
	await vi.waitFor(() =>
		expect(screen.queryByRole("button", { name: "Pin" })).toBeNull(),
	);
	const pinned = screen.getByRole("button", { name: "Deploys" });
	expect([...docs.keys()]).toEqual([
		"data/users/u_viewer/lists/dashboards/deploys-1765990000000",
	]);
	fireEvent.click(screen.getByRole("button", { name: "Overview" }));
	expect(await screen.findByRole("heading", { name: "Overview" })).toBeTruthy();
	fireEvent.click(pinned);
	expect(await screen.findByRole("heading", { name: "Deploys" })).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: "Unpin Deploys" }));
	await vi.waitFor(() => expect(docs.size).toBe(0));
});

it("corrects a refused layout once with the problems it had", async () => {
	const sample = vi
		.fn<Sampler>()
		.mockResolvedValueOnce({
			text: 'root = Dashboard("Secrets", [v])\nv = Widget("v", "table", "monitoring-secrets", "Secrets", 2)',
			truncated: false,
		})
		.mockResolvedValueOnce({ text: composed, truncated: false });
	render(
		<Workspace
			mcp={quiet}
			servedTools={["monitoring-releases"]}
			sample={sample}
		/>,
	);
	openComposer();
	fireEvent.change(screen.getByLabelText("Ask for a dashboard"), {
		target: { value: "Show deployments" },
	});
	fireEvent.click(screen.getByRole("button", { name: "Compose" }));
	expect(await screen.findByRole("heading", { name: "Deploys" })).toBeTruthy();
	expect(sample).toHaveBeenCalledTimes(2);
	expect(sample.mock.calls[1]?.[0]).toContain(
		"- unavailable: monitoring-secrets",
	);
});

it("says plainly when a layout still does not fit and keeps the dashboard", async () => {
	const sample = vi.fn<Sampler>(async () => ({
		text: 'root = Dashboard("Secrets", [v])\nv = Widget("v", "table", "monitoring-secrets", "Secrets", 2)',
		truncated: false,
	}));
	render(
		<Workspace
			mcp={quiet}
			servedTools={["monitoring-releases"]}
			sample={sample}
		/>,
	);
	openComposer();
	fireEvent.change(screen.getByLabelText("Ask for a dashboard"), {
		target: { value: "Show secrets" },
	});
	fireEvent.click(screen.getByRole("button", { name: "Compose" }));
	expect(
		await screen.findByText(
			"Claude's layout still did not fit HoBo's widgets after one correction. Ask for it in other words.",
		),
	).toBeTruthy();
	expect(sample).toHaveBeenCalledTimes(2);
	expect(screen.getByText("What HoBo refused").tagName).toBe("SUMMARY");
	expect(screen.getByText("unavailable: monitoring-secrets")).toBeTruthy();
	expect(screen.queryByRole("button", { name: "Pin" })).toBeNull();
});

it("opens the command a dashboard action names, without running it", async () => {
	const callTool = vi.fn<CommandCaller["callTool"]>();
	const sample = vi.fn<Sampler>(async () => ({
		text: `root = Dashboard("Release watch", [releases], [check])
releases = Widget("releases", "table", "monitoring-releases", "Deployments", 2)
check = ToolAction("check", "Compare the deployed resources with the Bindle", "Check drift", "drift")`,
		truncated: false,
	}));
	render(
		<Workspace
			mcp={quiet}
			servedTools={defaultTools}
			commandTools={["doctor", "drift"]}
			runner={{ callTool }}
			sample={sample}
		/>,
	);
	openComposer();
	fireEvent.change(screen.getByLabelText("Ask for a dashboard"), {
		target: { value: "Deployments with a drift check" },
	});
	fireEvent.click(screen.getByRole("button", { name: "Compose" }));
	const prompt = await vi.waitFor(() => {
		const sent = sample.mock.calls[0]?.[0];
		if (!sent) throw new Error("not sampled yet");
		return sent;
	});
	expect(prompt).toContain("one of these commands: doctor, drift");
	expect(prompt).not.toMatch(/observation tools: [^.]*\bdeploy\b/);
	const heading = await vi.waitFor(() => {
		fireEvent.click(screen.getByRole("button", { name: "Check drift" }));
		return screen.getByRole("heading", { level: 2, name: "hobo drift" });
	});
	expect(heading.textContent).toBe("hobo drift");
	expect(callTool).not.toHaveBeenCalled();
});

it("hides composing once the viewer declines Claude", async () => {
	const sample: Sampler = () => Promise.reject({ code: "not_granted" });
	render(<Workspace mcp={quiet} servedTools={defaultTools} sample={sample} />);
	openComposer();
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
	expect(screen.queryByRole("heading", { name: "Open incidents" })).toBeNull();
	expect(screen.queryByText("This dashboard cannot be shown")).toBeNull();
});

it("shows how to connect, not empty cards, when the monitor serves nothing", () => {
	const onRetry = vi.fn();
	render(<Workspace mcp={quiet} servedTools={[]} onRetry={onRetry} />);
	expect(
		screen.getByRole("heading", { name: "Connect HoBo Monitor" }),
	).toBeTruthy();
	expect(
		screen.getByText(/has not been granted the hobo-monitor server/),
	).toBeTruthy();
	expect(screen.queryByRole("article")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Check again" }));
	expect(onRetry).toHaveBeenCalledTimes(1);
});
