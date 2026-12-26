import { pathToFileURL } from "node:url";
import {
	asList,
	asNumber,
	asObject,
	asText,
	createHttp,
	githubApiAccess,
	type Http,
	ISSUE_LABEL,
	type JsonValue,
	parseJobs,
	parseJson,
} from "./ci-health.mts";

export const TITLE_PREFIX = "main red: ";
const FILES_MARKER = "main-red-files:";

export type FailingTest = Readonly<{ file: string; test: string }>;

export type RedIssue = Readonly<{
	number: number;
	title: string;
	files: readonly string[];
}>;

export type ChangedPull = Readonly<{
	number: number;
	files: readonly string[];
}>;

const ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "gu");
const STAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z ?/u;
const VITEST_RUN = /^RUN\s+v\S+\s+(\/\S+)$/u;
const VITEST_FAIL =
	/^FAIL\s+(?:\S+\s+)?(\S+\.(?:test|spec)\.[cm]?[jt]sx?) > (.+)$/u;
const NODE_LOCATION = /^test at (?:file:\/\/)?(\S+?):\d+:\d+$/u;
const NODE_NAME = /^✖ (.+?)(?: \([\d.]+m?s\))?$/u;

function inRepository(path: string, name: string, directory: string): string {
	const root = `/${name}/${name}/`;
	const at = path.indexOf(root);
	if (at >= 0) return path.slice(at + root.length);
	if (path.startsWith("/") || directory === "") return path;
	return `${directory}/${path}`;
}

export function failingTests(
	log: string,
	repositoryName: string,
): FailingTest[] {
	const found = new Map<string, FailingTest>();
	let directory = "";
	let location: string | undefined;
	for (const raw of log.split("\n")) {
		const line = raw.replace(STAMP, "").replace(ESCAPE, "").trim();
		if (line.startsWith("##[group]") || line.startsWith("##[endgroup]")) {
			directory = "";
			continue;
		}
		const run = VITEST_RUN.exec(line);
		if (run?.[1]) {
			directory = inRepository(`${run[1]}/`, repositoryName, "").slice(0, -1);
			continue;
		}
		const vitest = VITEST_FAIL.exec(line);
		if (vitest?.[1] && vitest[2]) {
			const file = inRepository(vitest[1], repositoryName, directory);
			found.set(`${file}\0${vitest[2]}`, { file, test: vitest[2] });
			continue;
		}
		const at = NODE_LOCATION.exec(line);
		if (at?.[1]) {
			location = inRepository(at[1], repositoryName, directory);
			continue;
		}
		const name = location === undefined ? null : NODE_NAME.exec(line);
		if (location !== undefined && name?.[1]) {
			found.set(`${location}\0${name[1]}`, { file: location, test: name[1] });
			location = undefined;
		}
	}
	return [...found.values()];
}

export function issueTitle(check: string): string {
	return `${TITLE_PREFIX}${check}`.slice(0, 250);
}

export type RedRun = Readonly<{
	check: string;
	tests: readonly FailingTest[];
	runUrl: string;
	sha: string;
}>;

export function issueBody(run: RedRun): string {
	const files = [...new Set(run.tests.map((test) => test.file))].sort();
	const lines = run.tests.length
		? run.tests.map((test) => `- \`${test.file}\`: ${test.test}`)
		: ["- no failing test was found in the job log; read the run"];
	return [
		`\`${run.check}\` failed on main at ${run.sha} ([run](${run.runUrl})).`,
		"",
		"Failing tests:",
		...lines,
		"",
		"One pull request fixes this. Before opening another, check the open pull requests that change these files; `pnpm run stack:land` refuses to queue a second one.",
		"",
		`<!-- ${FILES_MARKER} ${JSON.stringify(files)} -->`,
	].join("\n");
}

export function redFiles(body: string): string[] {
	const at = body.lastIndexOf(`<!-- ${FILES_MARKER} `);
	if (at < 0) return [];
	const start = at + FILES_MARKER.length + 6;
	const end = body.indexOf(" -->", start);
	if (end < 0) return [];
	return asList(parseJson(body.slice(start, end))).flatMap(
		(file) => asText(file) ?? [],
	);
}

export function parseRedIssues(page: JsonValue | undefined): RedIssue[] {
	return asList(page).flatMap((entry) => {
		const issue = asObject(entry);
		const number = asNumber(issue?.number);
		const title = asText(issue?.title) ?? "";
		if (
			number === undefined ||
			issue?.pull_request !== undefined ||
			!title.startsWith(TITLE_PREFIX)
		)
			return [];
		return [{ number, title, files: redFiles(asText(issue?.body) ?? "") }];
	});
}

export function duplicateFixRefusals(
	pull: number,
	changed: readonly string[],
	issues: readonly RedIssue[],
	others: readonly ChangedPull[],
): string[] {
	const refusals: string[] = [];
	for (const issue of issues)
		for (const file of issue.files) {
			if (!changed.includes(file)) continue;
			const fixers = others
				.filter((other) => other.number !== pull && other.files.includes(file))
				.map((other) => `#${other.number}`);
			if (fixers.length === 0) continue;
			refusals.push(
				`#${pull}: refused: main is red on ${file} (#${issue.number} ${issue.title}) and ${fixers.join(", ")} already changes it; land that fix instead`,
			);
		}
	return refusals;
}

async function openRedIssues(
	http: Http,
	repository: string,
): Promise<RedIssue[]> {
	return parseRedIssues(
		await http.github(
			`/repos/${repository}/issues?labels=${ISSUE_LABEL}&state=open&per_page=100`,
		),
	);
}

export type MainRedEnvironment = Readonly<{
	repository: string;
	runId: string;
	conclusion: string;
	sha: string;
	runUrl: string;
}>;

export async function syncMainRed(
	http: Http,
	run: MainRedEnvironment,
	readLog: (jobId: number) => Promise<string>,
): Promise<string[]> {
	const open = await openRedIssues(http, run.repository);
	const done: string[] = [];
	if (run.conclusion === "success") {
		for (const issue of open) {
			await http.github(
				`/repos/${run.repository}/issues/${issue.number}/comments`,
				{
					method: "POST",
					writes: "issue",
					body: JSON.stringify({
						body: `main is green again at ${run.sha} ([run](${run.runUrl})).`,
					}),
				},
			);
			await http.github(`/repos/${run.repository}/issues/${issue.number}`, {
				method: "PATCH",
				writes: "issue",
				body: JSON.stringify({ state: "closed" }),
			});
			done.push(`closed #${issue.number}`);
		}
		return done;
	}
	if (run.conclusion !== "failure") return done;
	const jobs = parseJobs(
		await http.github(
			`/repos/${run.repository}/actions/runs/${run.runId}/jobs?per_page=100`,
		),
	).filter((job) => job.conclusion === "failure");
	const name = run.repository.split("/")[1] ?? run.repository;
	for (const job of jobs) {
		const tests = failingTests(await readLog(job.id), name);
		const title = issueTitle(job.name);
		const body = issueBody({
			check: job.name,
			tests,
			runUrl: job.htmlUrl || run.runUrl,
			sha: run.sha,
		});
		const existing = open.find((issue) => issue.title === title);
		if (existing) {
			await http.github(`/repos/${run.repository}/issues/${existing.number}`, {
				method: "PATCH",
				writes: "issue",
				body: JSON.stringify({ body }),
			});
			done.push(`updated #${existing.number}`);
			continue;
		}
		const created = await http.github(`/repos/${run.repository}/issues`, {
			method: "POST",
			writes: "issue",
			body: JSON.stringify({ title, body, labels: [ISSUE_LABEL] }),
		});
		done.push(`opened #${asNumber(asObject(created)?.number) ?? "?"}`);
	}
	return done;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
	const value = env[name];
	if (!value) throw new Error(`set ${name}`);
	return value;
}

export async function main(env: NodeJS.ProcessEnv = process.env) {
	const access = githubApiAccess(env);
	const http = createHttp({
		token: access.token ?? "",
		apiUrl: access.apiUrl,
		fetch,
		reader: "main-red",
	});
	const run: MainRedEnvironment = {
		repository: required(env, "GITHUB_REPOSITORY"),
		runId: required(env, "MAIN_RED_RUN_ID"),
		conclusion: required(env, "MAIN_RED_CONCLUSION"),
		sha: required(env, "MAIN_RED_HEAD_SHA"),
		runUrl: required(env, "MAIN_RED_RUN_URL"),
	};
	const readLog = async (jobId: number) => {
		const response = await http.raw(
			`${access.apiUrl}/repos/${run.repository}/actions/jobs/${jobId}/logs`,
			{
				Accept: "application/vnd.github+json",
				Authorization: `Bearer ${http.token}`,
			},
		);
		return response.ok ? response.text() : "";
	};
	for (const line of await syncMainRed(http, run, readLog)) console.log(line);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
