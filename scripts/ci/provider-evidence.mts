#!/usr/bin/env node
import { existsSync, globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PROVIDER_EVIDENCE_WINDOW_MS } from "#hobo/manifest-profiles/evidence-window";
import { listPackageDirs, REPO_ROOT } from "../lib/workspace-packages.mts";
import {
	asList,
	asNumber,
	asObject,
	asText,
	createHttp,
	githubApiAccess,
	type JsonValue,
	parseJson,
} from "./ci-health.mts";
import { cueBinary } from "./dependency-advisories.mts";
import {
	type CitedSource,
	providerSources,
	readObservations,
	type SourceFinding,
	sourceFindings,
	unofferedSources,
} from "./evidence-observations.mts";
import { attempt, reportVerdicts, type Verdict } from "./signal-issues.mts";

const PROVIDERS = "packages/internal/providers/";
const DATED = /\bevidenceExpiresAtMs\b|\bvalidUntil\b/u;
const DAY_MS = 86_400_000;
export const WARNING_DAYS = 30;
const GUIDE =
	"See docs/ci/health-monitor.md (provider evidence) for what this signal means and what to do.";

export type DatedEvidence = Readonly<{
	id: string;
	directory: string;
	checkedAt: string;
	expiresAtMs: number;
	sources: readonly string[];
}>;

type Exported = JsonValue | Map<string, JsonValue> | undefined;

function* objectsIn(
	value: Exported,
	seen: Set<Exported> = new Set(),
): Generator<NonNullable<ReturnType<typeof asObject>>> {
	if (seen.has(value)) return;
	seen.add(value);
	if (value instanceof Map || Array.isArray(value)) {
		for (const entry of value.values()) yield* objectsIn(entry, seen);
		return;
	}
	const object = asObject(value);
	if (object === undefined) return;
	yield object;
	for (const entry of Object.values(object)) yield* objectsIn(entry, seen);
}

export function datedEvidence(
	directory: string,
	exported: Readonly<Record<string, Exported>>,
): DatedEvidence[] {
	const objects = Object.values(exported).flatMap((value) => [
		...objectsIn(value),
	]);
	const cited = objects.flatMap((object) =>
		asText(object.checkedAt ?? object.checkedOn) === undefined
			? []
			: (asText(object.url) ?? []),
	);
	const found = new Map<string, DatedEvidence>();
	const add = (
		id: string | undefined,
		expiresAtMs: number | undefined,
		observedAt: string | undefined,
		sources: readonly string[],
	) => {
		if (id === undefined || expiresAtMs === undefined) return;
		if (!Number.isFinite(expiresAtMs))
			throw new Error(`${directory}: ${id} has an expiry that is not a date`);
		const key = `${id} ${expiresAtMs}`;
		const known = found.get(key)?.sources ?? [];
		found.set(key, {
			id,
			directory,
			checkedAt: (
				observedAt ??
				new Date(expiresAtMs - PROVIDER_EVIDENCE_WINDOW_MS).toISOString()
			).slice(0, 10),
			expiresAtMs,
			sources: [...new Set([...known, ...sources])],
		});
	};
	for (const object of objects) {
		const facts = asObject(object.semantics) ?? object;
		if (facts.evidenceSignatureValid === true)
			add(
				asText(object.definitionId ?? object.id),
				asNumber(facts.evidenceExpiresAtMs),
				undefined,
				asList(facts.sourceEvidenceRefs).flatMap((ref) => asText(ref) ?? []),
			);
		const price = asObject(object.evidence) ?? object;
		const validUntil = asText(price.validUntil);
		if (validUntil !== undefined)
			add(
				asText(object.id ?? object.provider),
				Date.parse(validUntil),
				asText(price.observedAt),
				[asText(price.source)].flatMap((source) => source ?? []),
			);
	}
	return [...found.values()].map((entry) =>
		entry.sources.length > 0
			? entry
			: { ...entry, sources: [...new Set(cited)] },
	);
}

export function citedSources(
	evidence: readonly DatedEvidence[],
): CitedSource[] {
	const cited = evidence.flatMap(({ id, directory, checkedAt, sources }) => {
		if (sources.length === 0)
			throw new Error(`${directory}: ${id} is dated but cites no source`);
		return sources.map((url) => ({ directory, url, checkedAt }));
	});
	return [
		...new Map(
			cited.map((source) => [JSON.stringify(source), source]),
		).values(),
	];
}

export function evidenceVerdict(
	evidence: readonly DatedEvidence[],
	findings: readonly SourceFinding[],
	nowMs: number,
): Verdict {
	if (evidence.length === 0)
		throw new Error("no provider package publishes dated evidence");
	const groups = new Map<string, DatedEvidence[]>();
	for (const entry of [...evidence].sort(
		(a, b) => a.expiresAtMs - b.expiresAtMs || (a.id < b.id ? -1 : 1),
	)) {
		const key = JSON.stringify([
			entry.expiresAtMs,
			entry.directory,
			[...entry.sources].sort(),
		]);
		groups.set(key, [...(groups.get(key) ?? []), entry]);
	}
	const due = evidence.filter(
		({ expiresAtMs }) => expiresAtMs - nowMs <= WARNING_DAYS * DAY_MS,
	);
	const expired = due.filter(({ expiresAtMs }) => expiresAtMs <= nowMs).length;
	const found = (kind: SourceFinding["kind"]) =>
		findings.filter((finding) => finding.kind === kind).length;
	const failed = found("changed") + found("unobserved");
	const unread = found("unread");
	const counts = [
		...(expired > 0 ? [`${expired} expired`] : []),
		...(due.length > expired
			? [`${due.length - expired} expiring within ${WARNING_DAYS} days`]
			: []),
		...(found("changed") > 0
			? [`${found("changed")} source(s) contradict what was recorded`]
			: []),
		...(found("unobserved") > 0
			? [`${found("unobserved")} source(s) dated without an observation`]
			: []),
		...(unread > 0 ? [`${unread} source(s) could not be read`] : []),
	];
	const state =
		due.length + failed > 0 ? "breach" : unread > 0 ? "unknown" : "clear";
	return {
		state,
		summary:
			state === "clear"
				? `each of the ${evidence.length} dated provider facts is good for more than ${WARNING_DAYS} days, and each of their ${citedSources(evidence).length} sources still says what was recorded`
				: `provider evidence: ${counts.join(", ")}`,
		evidence: [
			...findings.map(
				({ kind, url, directory, why }) =>
					`**${kind}** ${url} in \`${directory}\`: ${why}`,
			),
			...[...groups.values()].flatMap((entries) => {
				const [first] = entries;
				if (first === undefined) return [];
				const days = Math.floor((first.expiresAtMs - nowMs) / DAY_MS);
				const when =
					first.expiresAtMs <= nowMs ? "**expired**" : `${days} days left,`;
				return [
					`${when} ${new Date(first.expiresAtMs).toISOString().slice(0, 10)}: ${entries.map(({ id }) => `\`${id}\``).join(", ")} in \`${first.directory}\`. Read ${first.sources.join(" , ")}`,
				];
			}),
		],
	};
}

export async function readProviderEvidence(
	root: string = REPO_ROOT,
): Promise<DatedEvidence[]> {
	const evidence: DatedEvidence[] = [];
	for (const directory of listPackageDirs(root)) {
		if (!directory.startsWith(PROVIDERS)) continue;
		const sources = globSync("src/**/*.ts", { cwd: join(root, directory) });
		if (
			!sources.some((file) =>
				DATED.test(readFileSync(join(root, directory, file), "utf8")),
			)
		)
			continue;
		const manifest = asObject(
			parseJson(readFileSync(join(root, directory, "package.json"), "utf8")),
		);
		const main = asText(asObject(asObject(manifest?.exports)?.["."])?.default);
		if (main === undefined) continue;
		const file = join(root, directory, main);
		if (!existsSync(file))
			throw new Error(
				`${directory}: build the package first, ${main} is missing`,
			);
		evidence.push(
			...datedEvidence(directory, await import(pathToFileURL(file).href)),
		);
	}
	return evidence;
}

export async function main(env: NodeJS.ProcessEnv = process.env) {
	const repository = env.GITHUB_REPOSITORY;
	if (!repository) throw new Error("set GITHUB_REPOSITORY");
	const access = githubApiAccess(env);
	const now = new Date();
	return reportVerdicts(
		{
			E1: await attempt(async () => {
				const evidence = await readProviderEvidence();
				const observations = readObservations(cueBinary(env));
				const cited = citedSources(evidence);
				return evidenceVerdict(
					evidence,
					await sourceFindings(
						[
							...cited,
							...unofferedSources(providerSources(), observations, cited),
						],
						observations,
					),
					now.getTime(),
				);
			}),
		},
		{
			http: createHttp({
				token: access.token ?? "",
				apiUrl: access.apiUrl,
				fetch,
				reader: "provider-evidence",
			}),
			repository,
			env,
			now,
			guide: GUIDE,
			dryRun: env.PROVIDER_EVIDENCE_DRY_RUN === "true",
		},
	);
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href)
	process.exitCode = await main();
