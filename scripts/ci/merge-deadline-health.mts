import { pathToFileURL } from "node:url";
import {
	asList,
	asNumber,
	asObject,
	asText,
	createHttp,
	githubApiAccess,
	givingWay,
	type Http,
	type JsonValue,
	parseAnnotations,
	parseJobs,
} from "./ci-health.mts";
import { mergeQueueTimeoutMinutes } from "./ci-lanes.mts";
import {
	LANE_FORECAST_TITLE,
	type LaneForecast,
	parseLaneForecast,
} from "./lane-forecast.mts";
import { attempt, reportVerdicts, type Verdict } from "./signal-issues.mts";

const GUIDE = "Guide: docs/ci/health-monitor.md, Merge queue deadline.";

export function queueTimeoutVerdict(
	liveRules: JsonValue | undefined,
	recordedMinutes: number,
): Verdict {
	const queues = asList(liveRules)
		.map(asObject)
		.filter((rule) => asText(rule?.type) === "merge_queue");
	const live = queues.flatMap(
		(rule) =>
			asNumber(asObject(rule?.parameters)?.check_response_timeout_minutes) ??
			[],
	);
	if (live.length === 0)
		return {
			state: "unknown",
			summary: "GitHub returned no merge queue check timeout for main",
			evidence: [],
		};
	const strictest = Math.min(...live);
	return {
		state: strictest === recordedMinutes ? "clear" : "breach",
		summary:
			strictest === recordedMinutes
				? `the merge queue's check timeout is ${strictest} minutes, as recorded`
				: `the merge queue's check timeout is ${strictest} minutes, but .github/rulesets/main.json records ${recordedMinutes}`,
		evidence: [],
	};
}

const RUNS_READ = 5;
const RUNS_WITH_FORECASTS = 2;
const DRIFT_RATIO = 1.25;
const DRIFT_SECONDS = 60;

export type RecordedForecast = LaneForecast & Readonly<{ url: string }>;

export function laneTimesVerdict(
	forecasts: readonly RecordedForecast[],
): Verdict {
	const describe = (entry: RecordedForecast) =>
		`${entry.wholeWorkspace ? "whole-workspace" : "scoped"} plan, \`${entry.lanes.join(", ")}\`: forecast ${entry.forecast} s, took ${entry.actual} s (${entry.url})`;
	if (forecasts.length === 0)
		return {
			state: "unknown",
			summary: `the newest ${RUNS_READ} merge groups carry no lane time forecast`,
			evidence: [],
		};
	const slow = forecasts.filter(
		({ forecast, actual }) =>
			actual > forecast * DRIFT_RATIO && actual > forecast + DRIFT_SECONDS,
	);
	return slow.length
		? {
				state: "breach",
				summary: `${slow.length} of ${forecasts.length} merge-group jobs ran longer than the slowest recorded lane times`,
				evidence: slow.map(describe),
			}
		: {
				state: "clear",
				summary: `${forecasts.length} merge-group jobs ran within the recorded lane times`,
				evidence: forecasts.map(describe),
			};
}

export async function readLaneForecasts(
	http: Pick<Http, "github">,
	repository: string,
): Promise<RecordedForecast[]> {
	const listed = asObject(
		await http.github(
			`/repos/${repository}/actions/workflows/hobo-ci.yml/runs?event=merge_group&status=completed&per_page=${RUNS_READ}`,
		),
	);
	const forecasts: RecordedForecast[] = [];
	let runsWithForecasts = 0;
	for (const run of asList(listed?.workflow_runs).map(asObject)) {
		const id = asNumber(run?.id);
		if (id === undefined) continue;
		const jobs = parseJobs(
			await http.github(
				`/repos/${repository}/actions/runs/${id}/jobs?per_page=100`,
			),
		).filter(
			(job) => job.name.startsWith("Validate ") && job.conclusion === "success",
		);
		const found: RecordedForecast[] = [];
		for (const job of jobs)
			for (const annotation of parseAnnotations(
				await http.github(
					`/repos/${repository}/check-runs/${job.id}/annotations?per_page=100`,
				),
			)) {
				if (annotation.title !== LANE_FORECAST_TITLE) continue;
				const forecast = parseLaneForecast(annotation.message);
				if (!forecast)
					throw new Error(`unreadable lane time forecast in ${job.htmlUrl}`);
				found.push({ ...forecast, url: job.htmlUrl });
			}
		forecasts.push(...found);
		if (found.length) runsWithForecasts += 1;
		if (runsWithForecasts === RUNS_WITH_FORECASTS) break;
	}
	return forecasts;
}

export async function main(env: NodeJS.ProcessEnv = process.env) {
	const repository = env.GITHUB_REPOSITORY;
	if (!repository) throw new Error("set GITHUB_REPOSITORY");
	const access = githubApiAccess(env);
	const connection = {
		token: access.token ?? "",
		apiUrl: access.apiUrl,
		fetch,
	};
	const http = createHttp({ ...connection, reader: "merge-deadline" });
	const laneTimes = givingWay(
		createHttp({ ...connection, reader: "lane-times" }),
	);
	const verdicts = {
		Q1: await attempt(async () =>
			queueTimeoutVerdict(
				await http.github(`/repos/${repository}/rules/branches/main`),
				mergeQueueTimeoutMinutes(),
			),
		),
		Q2: await attempt(async () =>
			laneTimesVerdict(await readLaneForecasts(laneTimes, repository)),
		),
	};
	return reportVerdicts(verdicts, {
		http,
		repository,
		env,
		now: new Date(),
		guide: GUIDE,
		dryRun: env.MERGE_DEADLINE_DRY_RUN === "true",
	});
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href)
	process.exitCode = await main();
