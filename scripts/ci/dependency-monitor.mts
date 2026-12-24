#!/usr/bin/env node
import { readFileSync } from "node:fs";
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
import {
	type AgeException,
	agedExceptions,
	readAgeExceptions,
} from "./release-age.mts";
import { attempt, reportVerdicts, type Verdict } from "./signal-issues.mts";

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

export function ageExceptionVerdict(
	exceptions: readonly AgeException[],
	unneeded: readonly string[],
): Verdict {
	return {
		state: unneeded.length > 0 ? "breach" : "clear",
		summary:
			unneeded.length > 0
				? `${count(unneeded.length, "release-age exception")} no longer needed`
				: `${count(exceptions.length, "release-age exception")} recorded, none out of date`,
		evidence: unneeded.map((line) => `${line}; delete it`),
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

export async function main(env: NodeJS.ProcessEnv = process.env) {
	const repository = env.GITHUB_REPOSITORY;
	if (!repository) throw new Error("set GITHUB_REPOSITORY");
	const access = githubApiAccess(env);
	const http = createHttp({
		token: access.token ?? "",
		apiUrl: access.apiUrl,
		fetch,
		reader: "dependency-monitor",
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
		D3: await attempt(async () => {
			const exceptions = readAgeExceptions(cueBinary(env));
			return ageExceptionVerdict(
				exceptions,
				await agedExceptions(
					parseLockfile(readFileSync(LOCKFILE, "utf8")),
					exceptions,
					now.getTime(),
				),
			);
		}),
	};
	return reportVerdicts(verdicts, {
		http,
		repository,
		env,
		now,
		guide: GUIDE,
		dryRun: env.DEPENDENCY_MONITOR_DRY_RUN === "true",
	});
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href)
	process.exitCode = await main();
