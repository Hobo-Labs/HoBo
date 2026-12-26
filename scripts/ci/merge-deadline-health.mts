import { pathToFileURL } from "node:url";
import {
	asList,
	asNumber,
	asObject,
	asText,
	createHttp,
	githubApiAccess,
	type JsonValue,
} from "./ci-health.mts";
import { mergeQueueTimeoutMinutes } from "./ci-lanes.mts";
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

export async function main(env: NodeJS.ProcessEnv = process.env) {
	const repository = env.GITHUB_REPOSITORY;
	if (!repository) throw new Error("set GITHUB_REPOSITORY");
	const access = githubApiAccess(env);
	const http = createHttp({
		token: access.token ?? "",
		apiUrl: access.apiUrl,
		fetch,
		reader: "merge-deadline",
	});
	const verdicts = {
		Q1: await attempt(async () =>
			queueTimeoutVerdict(
				await http.github(`/repos/${repository}/rules/branches/main`),
				mergeQueueTimeoutMinutes(),
			),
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
