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
					body: JSON.stringify({
						body: `Cleared: ${summary}.${options.runUrl ? ` Monitor run: ${options.runUrl}` : ""}`,
					}),
				},
			);
			await http.github(`/repos/${repository}/issues/${existing.number}`, {
				method: "PATCH",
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
				body: JSON.stringify(issue),
			});
		}
		done.push(
			`${signal}: opened #${asNumber(asObject(created)?.number) ?? "?"}`,
		);
	}
	return done;
}
