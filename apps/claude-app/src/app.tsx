import {
	composeDashboard,
	createWidgetLibrary,
	type ParsedAction,
	type ParsedWidgetView,
	Renderer,
	WidgetDataProvider,
} from "@hobo/ui-widgets";
import { useEffect, useMemo, useState } from "react";
import { DEFAULT_DASHBOARD } from "../config/default-dashboard.js";
import {
	MONITOR_SERVER,
	type ObservationWatcher,
	type SourceUpdate,
	watchObservation,
} from "../platform/connector.js";
import type { DesktopBridge } from "./desktop.js";
import { DesktopAlerts } from "./desktop-alerts.js";
import { observationView } from "./observation-view.js";

export const widgetLibrary: ReturnType<typeof createWidgetLibrary> =
	createWidgetLibrary();

type Tracked = Readonly<{
	status: SourceUpdate["status"];
	page: SourceUpdate["page"] | undefined;
	receivedAtMs: number;
}>;

type Updates = ReadonlyMap<string, Tracked>;

const NO_ACTIONS: readonly string[] = [];

const MONITOR_CONFIG = `{
  "mcpServers": {
    "hobo-monitor": {
      "command": "hobo-mcp",
      "args": ["--monitor", "/absolute/path/to/your/project"]
    }
  }
}`;

const HOBO_CONFIG = `{
  "mcpServers": {
    "hobo": {
      "command": "hobo-mcp"
    }
  }
}`;

export type SetupReason = "no-mcp" | "offline" | "commands";

const SETUP_COPY = {
	offline: {
		title: "Connect HoBo Monitor",
		lead: "The overview reads one project through the hobo-monitor server on your computer. It only reads, and needs no credentials.",
		extension: "HoBo Monitor",
		server: "hobo-monitor",
		config: MONITOR_CONFIG,
	},
	commands: {
		title: "Connect HoBo",
		lead: "Commands run through the hobo server on your computer, with the credentials of your own secret store.",
		extension: "HoBo",
		server: "hobo",
		config: HOBO_CONFIG,
	},
} as const;

const NOTICES = {
	invalid:
		"HoBo Monitor answered with data this page cannot read. Update hobo-mcp, then reload.",
	denied:
		"This page is not allowed to read HoBo Monitor. Allow it when Claude asks, or in the page's access settings.",
	stale: "HoBo Monitor stopped answering. Showing its last answer.",
} as const;

function noticeOf(
	statuses: readonly SourceUpdate["status"][],
): string | undefined {
	for (const state of ["invalid", "denied", "stale"] as const)
		if (statuses.some((status) => status.state === state))
			return NOTICES[state];
	return undefined;
}

export function Setup({
	reason,
	onRetry,
}: Readonly<{ reason: SetupReason; onRetry?: () => void }>) {
	if (reason === "no-mcp")
		return (
			<section data-slot="setup" aria-labelledby="setup-title">
				<h2 id="setup-title">Open HoBo in Claude Desktop</h2>
				<p>
					This page reads HoBo running on your computer, which only the Claude
					desktop app can reach. Open it there.
				</p>
			</section>
		);
	const copy = SETUP_COPY[reason];
	return (
		<section data-slot="setup" aria-labelledby="setup-title">
			<h2 id="setup-title">{copy.title}</h2>
			<p>{copy.lead}</p>
			<ol>
				<li>
					In Claude Desktop, install the {copy.extension} extension. Or open
					Settings, then Developer, then Edit Config, and add:
					<pre>{copy.config}</pre>
				</li>
				<li>Restart Claude.</li>
			</ol>
			<p>
				Already set up? Then this page has not been granted the {copy.server}{" "}
				server. Its owner grants it when publishing the page.
			</p>
			{onRetry ? (
				<button type="button" onClick={onRetry}>
					Check again
				</button>
			) : null}
		</section>
	);
}

export function HoboApp({
	mcp,
	servedTools,
	program = DEFAULT_DASHBOARD,
	server = MONITOR_SERVER,
	desktop = null,
	trayIcon,
	actionTools = NO_ACTIONS,
	onAction,
	onOffline,
}: Readonly<{
	mcp: ObservationWatcher;
	servedTools: Iterable<string>;
	program?: string;
	server?: string;
	desktop?: DesktopBridge | null;
	trayIcon?: string;
	actionTools?: readonly string[];
	onAction?: (action: ParsedAction) => void;
	onOffline?: (offline: boolean) => void;
}>) {
	const [updates, setUpdates] = useState<Updates>(new Map());
	const [attempt, setAttempt] = useState(0);
	const tools = useMemo(() => [...servedTools], [servedTools]);
	const composition = useMemo(
		() => composeDashboard(widgetLibrary, program, tools, actionTools),
		[program, tools, actionTools],
	);
	useEffect(() => {
		if (!composition.ok) return;
		const stops = composition.dashboard.widgets.map((widget) =>
			watchObservation(
				mcp,
				widget,
				(update) =>
					setUpdates((previous) =>
						new Map(previous).set(widget.id, {
							...update,
							page:
								update.status.state === "stale"
									? previous.get(widget.id)?.page
									: update.page,
							receivedAtMs: Date.now(),
						}),
					),
				server,
			),
		);
		return () => {
			for (const stop of stops) stop();
		};
	}, [composition, mcp, server, attempt]);
	const views = useMemo(() => {
		const map = new Map<string, ParsedWidgetView>();
		for (const [id, update] of updates)
			if (update.page)
				map.set(
					id,
					observationView(
						update.page,
						update.status.storedAtMs ?? update.receivedAtMs,
					),
				);
		return map;
	}, [updates]);
	const statuses = [...updates.values()].map((update) => update.status);
	const offline =
		statuses.length > 0 &&
		statuses.every((status) => status.state === "unavailable");
	useEffect(() => onOffline?.(offline), [offline, onOffline]);
	if (!composition.ok)
		return (
			<section data-slot="problems">
				<h2>This dashboard cannot be shown</h2>
				<p>
					It reads or acts through tools that this HoBo does not serve now.
					Unpin it and ask for the dashboard again.
				</p>
				<details>
					<summary>What HoBo refused</summary>
					<ul>
						{composition.problems.map((problem) => (
							<li key={problem}>{problem}</li>
						))}
					</ul>
				</details>
			</section>
		);
	if (offline)
		return (
			<Setup
				reason="offline"
				onRetry={() => {
					setUpdates(new Map());
					setAttempt((count) => count + 1);
				}}
			/>
		);
	const notice = noticeOf(statuses);
	return (
		<main data-slot="app">
			{notice ? (
				<p data-slot="notice" role="status">
					{notice}
				</p>
			) : null}
			<WidgetDataProvider
				views={views}
				{...(onAction === undefined ? {} : { onAction })}
			>
				<Renderer library={widgetLibrary} response={program} />
			</WidgetDataProvider>
			{desktop ? (
				<DesktopAlerts
					desktop={desktop}
					widgets={composition.dashboard.widgets}
					views={views}
					{...(trayIcon === undefined ? {} : { trayIcon })}
				/>
			) : null}
		</main>
	);
}
