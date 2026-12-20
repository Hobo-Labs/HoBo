export {
	checkPinnedDashboard,
	checkSampleFailure,
	checkSourceStatus,
	type ParsedPinnedDashboard,
	type ParsedSourceStatus,
	parsePinnedDashboard,
	parseSourceStatus,
} from "./_generated/cue/claude_app/parse.js";
export { HoboApp, Setup } from "./app.js";
export {
	type ComposeOutcome,
	type ComposeTools,
	composePrompt,
	extractProgram,
	requestDashboard,
	type Sampler,
} from "./compose-request.js";
export {
	MONITOR_SERVER,
	MONITOR_TOOLS,
	type ObservationWatcher,
	observationSources,
	type SourceUpdate,
	type WatchEvent,
	watchObservation,
} from "./connector.js";
export {
	DEFAULT_DASHBOARD,
	DEFAULT_TITLE,
	defaultDashboard,
} from "./default-dashboard.js";
export {
	type AppInstaller,
	collectAlerts,
	type DesktopBridge,
	deployHealth,
	type InstallAnswer,
	type InstallState,
} from "./desktop.js";
export { InstallOffer } from "./install-offer.js";
export { observationView } from "./observation-view.js";
export {
	listPins,
	type PinStore,
	pinDashboard,
	pinsPath,
	removePin,
	savePin,
} from "./pins.js";
export { dashboardTitle, type PinAccess, Workspace } from "./workspace.js";
