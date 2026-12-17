import { createWidgetLibrary } from "@hobo/ui-widgets";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ActionCaller } from "./actions.js";
import { HoboApp } from "./app.js";
import type { Sampler } from "./compose-request.js";
import { Composer } from "./composer.js";
import type { ObservationWatcher } from "./connector.js";
import { defaultDashboard } from "./default-dashboard.js";
import type { AppInstaller, DesktopBridge } from "./desktop.js";
import { InstallOffer } from "./install-offer.js";
import {
	listPins,
	type PinnedDashboardRecord,
	type PinStore,
	pinDashboard,
	removePin,
	savePin,
} from "./pins.js";

export type PinAccess = Readonly<{ db: PinStore; userId: string }>;

type Shown = Readonly<{
	program: string;
	request: string;
	pinned: boolean;
}>;

const TITLE = /Dashboard\(\s*"([^"]{1,80})"/;

export function dashboardTitle(program: string): string {
	return TITLE.exec(program)?.[1] ?? "Dashboard";
}

export function Workspace({
	mcp,
	servedTools,
	sample = null,
	pins = null,
	desktop = null,
	installer = null,
	trayIcon,
	caller = null,
	now = Date.now,
}: Readonly<{
	mcp: ObservationWatcher;
	servedTools: readonly string[];
	sample?: Sampler | null;
	pins?: PinAccess | null;
	desktop?: DesktopBridge | null;
	installer?: AppInstaller | null;
	trayIcon?: string;
	caller?: ActionCaller | null;
	now?: () => number;
}>) {
	const defaultShown = useMemo<Shown>(
		() => ({
			program: defaultDashboard(servedTools),
			request: "",
			pinned: true,
		}),
		[servedTools],
	);
	const [shown, setShown] = useState<Shown>(defaultShown);
	const [saved, setSaved] = useState<readonly PinnedDashboardRecord[]>([]);
	const [pinNote, setPinNote] = useState("");
	const library = useMemo(() => createWidgetLibrary(() => new Map()), []);
	const reload = useCallback(async () => {
		if (!pins) return;
		setSaved(await listPins(pins.db, pins.userId));
	}, [pins]);
	useEffect(() => {
		reload().catch(() => setPinNote("Pinned dashboards could not be read."));
	}, [reload]);
	const pin = () => {
		if (!pins) return;
		const record = pinDashboard(
			dashboardTitle(shown.program),
			shown.request,
			shown.program,
			now(),
		);
		savePin(pins.db, pins.userId, record)
			.then(() => {
				setShown({ ...shown, pinned: true });
				setPinNote("");
				return reload();
			})
			.catch(() => setPinNote("This dashboard could not be pinned."));
	};
	const unpin = (id: string) => {
		if (!pins) return;
		removePin(pins.db, pins.userId, id)
			.then(reload)
			.catch(() => setPinNote("That pin could not be removed."));
	};
	return (
		<div data-slot="workspace">
			<nav data-slot="dashboards" aria-label="Dashboards">
				<button
					type="button"
					aria-pressed={shown.program === defaultShown.program}
					onClick={() => setShown(defaultShown)}
				>
					HoBo operations
				</button>
				{saved.map((record) => (
					<span data-slot="pin" key={record.id}>
						<button
							type="button"
							aria-pressed={shown.program === record.program}
							title={record.request}
							onClick={() =>
								setShown({
									program: record.program,
									request: record.request,
									pinned: true,
								})
							}
						>
							{record.title}
						</button>
						<button
							type="button"
							aria-label={`Unpin ${record.title}`}
							onClick={() => unpin(record.id)}
						>
							<svg viewBox="0 0 16 16" aria-hidden="true">
								<path
									d="M4 4l8 8M12 4l-8 8"
									stroke="currentColor"
									strokeWidth="2.5"
									strokeLinecap="round"
								/>
							</svg>
						</button>
					</span>
				))}
				{pins && !shown.pinned ? (
					<button type="button" data-slot="pin-current" onClick={pin}>
						Pin this dashboard
					</button>
				) : null}
			</nav>
			{pinNote ? <p data-slot="pin-note">{pinNote}</p> : null}
			{installer && !desktop ? <InstallOffer installer={installer} /> : null}
			<HoboApp
				key={shown.program}
				mcp={mcp}
				servedTools={servedTools}
				program={shown.program}
				desktop={desktop}
				caller={caller}
				{...(trayIcon === undefined ? {} : { trayIcon })}
			/>
			{sample ? (
				<Composer
					sample={sample}
					library={library}
					servedTools={servedTools}
					onComposed={(request, program) =>
						setShown({ program, request, pinned: false })
					}
				/>
			) : null}
		</div>
	);
}
