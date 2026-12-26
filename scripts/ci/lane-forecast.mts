export const LANE_FORECAST_TITLE = "lane time forecast";

export type LaneForecast = Readonly<{
	wholeWorkspace: boolean;
	forecast: number;
	actual: number;
	lanes: readonly string[];
}>;

export function laneForecastMessage(entry: LaneForecast): string {
	return `plan=${entry.wholeWorkspace ? "whole-workspace" : "scoped"} forecast=${entry.forecast}s actual=${entry.actual}s lanes=${entry.lanes.join("+")}`;
}

export function parseLaneForecast(message: string): LaneForecast | undefined {
	const [, plan, forecast, actual, lanes] =
		/^plan=(whole-workspace|scoped) forecast=(\d+)s actual=(\d+)s lanes=(\S+)$/u.exec(
			message,
		) ?? [];
	return lanes
		? {
				wholeWorkspace: plan === "whole-workspace",
				forecast: Number(forecast),
				actual: Number(actual),
				lanes: lanes.split("+"),
			}
		: undefined;
}
