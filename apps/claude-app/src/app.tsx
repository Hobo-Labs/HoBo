import {
	composeDashboard,
	createWidgetLibrary,
	type ParsedAction,
	type ParsedWidgetView,
} from "@hobo/ui-widgets";
import { Renderer } from "@openuidev/react-lang";
import { useEffect, useMemo, useState } from "react";
import { ActionConfirm } from "./action-confirm.js";
import type { ActionCaller } from "./actions.js";
import {
	LOCAL_SERVER,
	MONITOR_SERVER,
	OBSERVATION_SERVERS,
	type ObservationWatcher,
	type SourceUpdate,
	watchObservation,
} from "./connector.js";
import { DEFAULT_DASHBOARD } from "./default-dashboard.js";
import type { DesktopBridge } from "./desktop.js";
import { DesktopAlerts } from "./desktop-alerts.js";
import { observationView } from "./observation-view.js";

type Tracked = Readonly<{
	status: SourceUpdate["status"];
	page: SourceUpdate["page"] | undefined;
	receivedAtMs: number;
}>;

type Updates = ReadonlyMap<string, Tracked>;

const STATE_NOTES = {
	connecting: "connecting",
	live: "live",
	stale: "showing the last answer",
	denied: "not allowed for this page",
	unavailable: "no HoBo server answered",
	invalid: "answered with something other than an observation page",
} as const;

function serverLabel(server: string | undefined): string {
	if (server === undefined) return "no server";
	return server === LOCAL_SERVER || server === MONITOR_SERVER
		? "local hobo"
		: server;
}

export function ConnectHint() {
	return (
		<section data-slot="connect-hint">
			<h2>Connect HoBo</h2>
			<p>
				This page reads HoBo through Claude. Open it in the Claude desktop app
				with the local <code>hobo</code> MCP server running, or add the HoBo CI
				connector in claude.ai Settings → Connectors.
			</p>
		</section>
	);
}

export function HoboApp({
	mcp,
	servedTools,
	program = DEFAULT_DASHBOARD,
	servers = OBSERVATION_SERVERS,
	desktop = null,
	trayIcon,
	caller = null,
}: Readonly<{
	mcp: ObservationWatcher;
	servedTools: Iterable<string>;
	program?: string;
	servers?: readonly string[];
	desktop?: DesktopBridge | null;
	trayIcon?: string;
	caller?: ActionCaller | null;
}>) {
	const [updates, setUpdates] = useState<Updates>(new Map());
	const [pending, setPending] = useState<ParsedAction | null>(null);
	const tools = useMemo(() => [...servedTools], [servedTools]);
	const composition = useMemo(
		() =>
			composeDashboard(
				createWidgetLibrary(() => new Map()),
				program,
				tools,
			),
		[program, tools],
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
				servers,
			),
		);
		return () => {
			for (const stop of stops) stop();
		};
	}, [composition, mcp, servers]);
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
	const library = useMemo(
		() => createWidgetLibrary(() => views, caller ? setPending : undefined),
		[views, caller],
	);
	if (!composition.ok)
		return (
			<section data-slot="problems">
				<h2>This dashboard cannot be shown</h2>
				<ul>
					{composition.problems.map((problem) => (
						<li key={problem}>{problem}</li>
					))}
				</ul>
			</section>
		);
	const statuses = [...updates.values()].map((update) => update.status);
	const answering = [
		...new Set(
			statuses
				.filter((status) => status.state === "live")
				.map((status) => serverLabel(status.server)),
		),
	];
	return (
		<main data-slot="app">
			<p data-slot="source-line">
				{answering.length > 0
					? `Reading ${answering.join(" and ")}`
					: "Looking for a HoBo server"}
			</p>
			<Renderer library={library} response={program} />
			{pending && caller ? (
				<ActionConfirm
					key={pending.id}
					action={pending}
					caller={caller}
					servers={servers.filter((server) => server !== MONITOR_SERVER)}
					onClose={() => setPending(null)}
				/>
			) : null}
			{desktop ? (
				<DesktopAlerts
					desktop={desktop}
					widgets={composition.dashboard.widgets}
					views={views}
					{...(trayIcon === undefined ? {} : { trayIcon })}
				/>
			) : null}
			<ul data-slot="source-status">
				{statuses
					.filter((status) => status.state !== "live")
					.map((status) => (
						<li key={status.widgetId} data-state={status.state}>
							{`${status.source}: ${STATE_NOTES[status.state]} (${serverLabel(status.server)}${status.reason ? `, ${status.reason}` : ""})`}
						</li>
					))}
			</ul>
		</main>
	);
}
