import { appendFileSync } from "node:fs";
import {
	asList,
	asNumber,
	asObject,
	asText,
	type Http,
	ISSUE_LABEL,
	type JsonValue,
} from "./ci-health.mts";

export type IssueOptions = Readonly<{ assignee: string; runUrl: string }>;

export type SignalIssue = Readonly<{
	signal: string;
	state: "clear" | "breach" | "unknown";
	summary: string;
	body: string;
}>;

function issuePrefix(signal: string): string {
	return `[ci-health] ${signal}:`;
}

export async function syncSignalIssues(
	http: Http,
	repository: string,
	results: readonly SignalIssue[],
	options: IssueOptions,
): Promise<string[]> {
	const open = asList(
		await http.github(
			`/repos/${repository}/issues?labels=${ISSUE_LABEL}&state=open&per_page=100`,
		),
	).flatMap((entry) => {
		const issue = asObject(entry);
		const number = asNumber(issue?.number);
		if (number === undefined || issue?.pull_request !== undefined) return [];
		return [{ number, title: asText(issue?.title) ?? "" }];
	});
	const done: string[] = [];
	for (const { signal, state, summary, body } of results) {
		const existing = open.find((issue) =>
			issue.title.startsWith(issuePrefix(signal)),
		);
		if (state === "clear" && existing) {
			await http.github(
				`/repos/${repository}/issues/${existing.number}/comments`,
				{
					method: "POST",
					writes: "issue",
					body: JSON.stringify({
						body: `Cleared: ${summary}.${options.runUrl ? ` Monitor run: ${options.runUrl}` : ""}`,
					}),
				},
			);
			await http.github(`/repos/${repository}/issues/${existing.number}`, {
				method: "PATCH",
				writes: "issue",
				body: JSON.stringify({ state: "closed", state_reason: "completed" }),
			});
			done.push(`${signal}: closed #${existing.number}`);
			continue;
		}
		if (state !== "breach") continue;
		const title = `${issuePrefix(signal)} ${summary}`.slice(0, 250);
		if (existing) {
			await http.github(`/repos/${repository}/issues/${existing.number}`, {
				method: "PATCH",
				writes: "issue",
				body: JSON.stringify({ title, body }),
			});
			done.push(`${signal}: updated #${existing.number}`);
			continue;
		}
		const issue = { title, body, labels: [ISSUE_LABEL] };
		let created: JsonValue | undefined;
		try {
			created = await http.github(`/repos/${repository}/issues`, {
				method: "POST",
				writes: "issue",
				body: JSON.stringify(
					options.assignee
						? { ...issue, assignees: [options.assignee] }
						: issue,
				),
			});
		} catch (error) {
			if (
				!options.assignee ||
				!(error instanceof Error ? error.message : String(error)).includes(
					" 422 ",
				)
			)
				throw error;
			created = await http.github(`/repos/${repository}/issues`, {
				method: "POST",
				writes: "issue",
				body: JSON.stringify(issue),
			});
		}
		done.push(
			`${signal}: opened #${asNumber(asObject(created)?.number) ?? "?"}`,
		);
	}
	return done;
}

export type Verdict = Omit<SignalIssue, "signal" | "body"> & {
	readonly evidence: readonly string[];
};

export async function attempt(read: () => Promise<Verdict>): Promise<Verdict> {
	try {
		return await read();
	} catch (error) {
		return {
			state: "unknown",
			summary: error instanceof Error ? error.message : String(error),
			evidence: [],
		};
	}
}

export async function reportVerdicts(
	verdicts: Readonly<Record<string, Verdict>>,
	options: Readonly<{
		http: Http;
		repository: string;
		env: NodeJS.ProcessEnv;
		now: Date;
		guide: string;
		dryRun: boolean;
	}>,
): Promise<0 | 1 | 2> {
	const { http, repository, env, now, guide, dryRun } = options;
	const runUrl =
		env.GITHUB_RUN_ID && env.GITHUB_SERVER_URL
			? `${env.GITHUB_SERVER_URL}/${repository}/actions/runs/${env.GITHUB_RUN_ID}`
			: "";
	const results = Object.entries(verdicts).map(
		([signal, { state, summary, evidence }]): SignalIssue => ({
			signal,
			state,
			summary,
			body: [
				`**${signal}**: ${summary}`,
				"",
				`Read ${now.toISOString()}.${runUrl ? ` Monitor run: ${runUrl}` : ""}`,
				...(evidence.length > 0
					? ["", ...evidence.map((line) => `- ${line}`)]
					: []),
				"",
				guide,
			]
				.join("\n")
				.slice(0, 60_000),
		}),
	);
	const report = results
		.map(({ signal, state, body }) => `## ${signal} ${state}\n\n${body}\n`)
		.join("\n");
	console.log(report);
	if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, report);
	if (dryRun) console.log("dry run: no issue written");
	else
		for (const line of await syncSignalIssues(http, repository, results, {
			assignee: env.CI_HEALTH_ASSIGNEE ?? "",
			runUrl,
		}))
			console.log(line);
	if (results.some(({ state }) => state === "unknown")) return 2;
	return results.some(({ state }) => state === "breach") ? 1 : 0;
}
