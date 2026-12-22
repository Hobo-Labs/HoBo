#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseLockfile, productionPackages } from "../lib/pnpm-lockfile.mts";
import {
	asList,
	asNumber,
	asObject,
	asText,
	createHttp,
	githubApiAccess,
	type Http,
} from "./ci-health.mts";
import {
	cueBinary,
	describeFinding,
	type Exception,
	type Finding,
	findAdvisories,
	isExcepted,
	LOCKFILE,
	readExceptions,
} from "./dependency-advisories.mts";
import { type SignalIssue, syncSignalIssues } from "./signal-issues.mts";

const DEPENDABOT_CONFIG = ".github/dependabot.yml";
const DEPENDABOT_WORKFLOW = "dynamic/dependabot/dependabot-updates";
const DAY_MS = 86_400_000;
const MAX_UPDATER_AGE_DAYS = 9;
const GUIDE =
	"See docs/ci/health-monitor.md (dependencies) for what this signal means and what to do.";

export type UpdaterRun = Readonly<{
	name: string;
	conclusion: string;
	createdAt: string;
	url: string;
}>;

type Verdict = Omit<SignalIssue, "signal" | "body"> & {
	readonly evidence: readonly string[];
};

function count(amount: number, one: string, many = `${one}s`): string {
	return `${amount} ${amount === 1 ? one : many}`;
}

export function advisoryVerdict(
	findings: readonly Finding[],
	exceptions: readonly Exception[],
	today: string,
): Verdict {
	const open = findings.filter(
		(finding) => !isExcepted(finding, exceptions, today),
	);
	const unused = exceptions.filter(
		(exception) =>
			!findings.some(
				(finding) =>
					finding.advisory === exception.advisory &&
					finding.package === exception.package,
			),
	);
	const expired = exceptions.filter(
		(exception) => exception.expires < today && !unused.includes(exception),
	);
	const packages = new Set(open.map((finding) => finding.package)).size;
	const advisories = new Set(
		open.map((finding) => `${finding.package}\0${finding.advisory}`),
	).size;
	const parts = [
		...(open.length > 0
			? [
					`${count(advisories, "known vulnerability", "known vulnerabilities")} in ${count(packages, "production package")}`,
				]
			: []),
		...(unused.length > 0 ? [count(unused.length, "unused exception")] : []),
	];
	return {
		state: parts.length > 0 ? "breach" : "clear",
		summary:
			parts.join(", ") ||
			`no known vulnerability in the production tree outside ${count(exceptions.length, "recorded exception")}`,
		evidence: [
			...open.map(describeFinding),
			...expired.map(
				(exception) =>
					`the exception for ${exception.package} ${exception.advisory} expired on ${exception.expires}`,
			),
			...unused.map(
				(exception) =>
					`the exception for ${exception.package} ${exception.advisory} matches nothing in the production tree; delete it`,
			),
		],
	};
}

export function configuredEcosystems(config: string): string[] {
	const ecosystems = [
		...config.matchAll(/^\s*-?\s*package-ecosystem:\s*["']?([a-z-]+)/gmu),
	].flatMap((match) => match[1] ?? []);
	if (ecosystems.length === 0)
		throw new Error(`${DEPENDABOT_CONFIG} configures no ecosystem`);
	return ecosystems;
}

function jobName(ecosystem: string): string {
	return ecosystem === "npm" ? "npm_and_yarn" : ecosystem.replaceAll("-", "_");
}

export function updaterVerdict(
	ecosystems: readonly string[],
	runs: readonly UpdaterRun[],
	nowMs: number,
): Verdict {
	const evidence: string[] = [];
	const stopped: string[] = [];
	for (const ecosystem of ecosystems) {
		const latest = runs
			.filter(
				(run) =>
					run.name.startsWith(`${jobName(ecosystem)} in `) &&
					!run.name.includes(" for "),
			)
			.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
		const ageDays = latest
			? (nowMs - Date.parse(latest.createdAt)) / DAY_MS
			: Number.POSITIVE_INFINITY;
		if (!latest || ageDays > MAX_UPDATER_AGE_DAYS)
			evidence.push(
				`${ecosystem}: no update run finished in ${MAX_UPDATER_AGE_DAYS} days${latest ? ` (last ${latest.createdAt}, ${latest.url})` : ""}`,
			);
		else if (latest.conclusion !== "success")
			evidence.push(
				`${ecosystem}: the latest update run ended ${latest.conclusion} (${latest.createdAt}, ${latest.url})`,
			);
		else continue;
		stopped.push(ecosystem);
	}
	return {
		state: stopped.length > 0 ? "breach" : "clear",
		summary:
			stopped.length > 0
				? `Dependabot is not updating ${stopped.join(", ")}`
				: `Dependabot's latest runs passed for ${ecosystems.join(", ")}`,
		evidence,
	};
}

export async function readUpdaterRuns(
	http: Http,
	repository: string,
): Promise<UpdaterRun[]> {
	const workflows = asObject(
		await http.github(`/repos/${repository}/actions/workflows?per_page=100`),
	);
	const id = asNumber(
		asList(workflows?.workflows)
			.map(asObject)
			.find((workflow) => asText(workflow?.path) === DEPENDABOT_WORKFLOW)?.id,
	);
	if (id === undefined) return [];
	const page = asObject(
		await http.github(
			`/repos/${repository}/actions/workflows/${id}/runs?status=completed&per_page=100`,
		),
	);
	return asList(page?.workflow_runs).flatMap((entry) => {
		const run = asObject(entry);
		const name = asText(run?.name);
		const createdAt = asText(run?.created_at);
		if (name === undefined || createdAt === undefined) return [];
		return [
			{
				name,
				createdAt,
				conclusion: asText(run?.conclusion) ?? "unknown",
				url: asText(run?.html_url) ?? "",
			},
		];
	});
}

async function attempt(read: () => Promise<Verdict>): Promise<Verdict> {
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

export async function main(env: NodeJS.ProcessEnv = process.env) {
	const repository = env.GITHUB_REPOSITORY;
	if (!repository) throw new Error("set GITHUB_REPOSITORY");
	const access = githubApiAccess(env);
	const http = createHttp({
		token: access.token ?? "",
		apiUrl: access.apiUrl,
		fetch,
	});
	const now = new Date();
	const verdicts = {
		D1: await attempt(async () =>
			advisoryVerdict(
				await findAdvisories(
					productionPackages(parseLockfile(readFileSync(LOCKFILE, "utf8"))),
				),
				readExceptions(cueBinary(env)),
				now.toISOString().slice(0, 10),
			),
		),
		D2: await attempt(async () =>
			updaterVerdict(
				configuredEcosystems(readFileSync(DEPENDABOT_CONFIG, "utf8")),
				await readUpdaterRuns(http, repository),
				now.getTime(),
			),
		),
	};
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
				GUIDE,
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
	if (env.DEPENDENCY_MONITOR_DRY_RUN === "true")
		console.log("dry run: no issue written");
	else
		for (const line of await syncSignalIssues(http, repository, results, {
			assignee: env.CI_HEALTH_ASSIGNEE ?? "",
			runUrl,
		}))
			console.log(line);
	if (results.some(({ state }) => state === "unknown")) return 2;
	return results.some(({ state }) => state === "breach") ? 1 : 0;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href)
	process.exitCode = await main();
