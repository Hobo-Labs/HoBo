import {
	executionLabels,
	executionStatus,
	type MeasuredRange,
	type ParsedExecutionEvidence,
	runLabels,
	runVerdict,
	stepLabels,
} from "@hobo/core/execution-evidence";
import {
	type CatalogApp,
	type CatalogTarget,
	loadAppCatalog,
} from "@hobo/example-try-site/app-catalog.ts";
import { loadExamplesCatalog } from "./catalog.js";
import { isPlace } from "./live/pool.js";
import { type App, isApp } from "./live/types.js";
import { examplesWorkspaceRoot } from "./yard-deploy-source.js";

export type { CatalogApp } from "@hobo/example-try-site/app-catalog.ts";

export async function loadListings(repoRoot = examplesWorkspaceRoot()) {
	const { apps } = await loadAppCatalog(repoRoot);
	return splitListings(apps);
}

const routeAnchors: ReadonlySet<string> = new Set(["ci", "gateway", "sandbox"]);

export function splitListings(apps: readonly CatalogApp[]) {
	const runnable: { readonly anchor: App; readonly app: CatalogApp }[] = [];
	const described: { readonly anchor: string; readonly app: CatalogApp }[] = [];
	for (const app of apps) {
		const { anchor } = app.page;
		if (isApp(anchor)) runnable.push({ anchor, app });
		else if (
			routeAnchors.has(anchor) ||
			app.targets.some(({ id, deploy }) => deploy && isPlace(id))
		)
			throw new Error(`The Examples page can’t run ${app.id} at #${anchor}.`);
		else described.push({ anchor, app });
	}
	return { runnable, described };
}

export async function publishedCatalog(repoRoot = examplesWorkspaceRoot()) {
	const [{ schemaVersion, apps }, examples] = await Promise.all([
		loadAppCatalog(repoRoot),
		loadExamplesCatalog(repoRoot),
	]);
	const builds = new Map(examples.map((example) => [example.id, example]));
	return {
		schemaVersion,
		apps: apps.map((app) => ({ ...app, example: builds.get(app.id) })),
	};
}

export const evidenceNote = (evidence: ParsedExecutionEvidence) =>
	evidence.mode === "live" && evidence.run
		? evidence.availability === "available"
			? "Live"
			: executionLabels[evidence.availability]
		: executionLabels[executionStatus(evidence, 0)];

const between = ({ min, spread }: MeasuredRange) =>
	spread === 0 ? `${min}` : `${min}–${min + spread}`;

export type RunNote = { readonly text: string; readonly passedOn?: string };

export function runNotes({
	id,
	evidence,
	version,
	run,
}: CatalogTarget): readonly RunNote[] {
	if (!run || !version) return [{ text: `Test: ${runLabels["never-run"]}` }];
	const verdict = runVerdict(run, {
		mode: evidence.mode,
		target: id,
		version,
	});
	const passed = verdict === "passed" && { passedOn: run.date };
	const summary = {
		text: `Test: ${runLabels[verdict]}, ${run.date}, revision ${run.revision.slice(0, 12)}`,
		...passed,
	};
	if (verdict === "other-version" || verdict === "never-run") return [summary];
	const { probe, firstUse, backup, restore, teardown } = run.steps;
	const steps = [
		`Start ${stepLabels[probe.verdict]}`,
		`first use ${stepLabels[firstUse.verdict]}`,
		`backup ${stepLabels[backup.verdict]}`,
		`restore ${stepLabels[restore.verdict]}`,
		`cleanup ${stepLabels[teardown.verdict]}`,
	];
	const { resources } = run;
	return [
		summary,
		{ text: `${steps.join(", ")}.` },
		{
			text:
				firstUse.verdict === "passed"
					? `First result: ${firstUse.result}`
					: `First use: ${firstUse.reason}`,
		},
		...(resources
			? [
					{
						text: `Measured: ${between(resources.memoryMb)} MB of memory and ${between(resources.cpuPercent)}% of one CPU. ${resources.scope}.`,
					},
				]
			: []),
	];
}

export const resourceNote = ({ minimumResources }: CatalogApp) =>
	minimumResources.status === "tested"
		? `Tested with ${minimumResources.cpus} CPU, ${minimumResources.memoryMb} MB of memory and ${minimumResources.diskMb} MB of disk on ${minimumResources.date}.`
		: minimumResources.note;

export type AppBackend = NonNullable<CatalogApp["backends"]>[number];

const featureLabels = {
	live: "works on the hosted service",
	local: "works on your computer",
	planned: "planned",
	unsupported: "not supported",
} as const;

export const backendFeatures = ({
	sql,
	authentication,
	files,
	realtime,
}: AppBackend) =>
	[
		{ name: "SQL", feature: sql },
		{ name: "Sign-in", feature: authentication },
		{ name: "Files", feature: files },
		{ name: "Realtime", feature: realtime },
	].map(({ name, feature }) => ({
		name,
		label: featureLabels[feature.status],
		how: feature.how,
		detail:
			"run" in feature
				? `Checked on ${feature.run.date} with ${feature.run.software.join(", ")}.`
				: `Next step: ${feature.next}`,
		source: feature.source,
	}));

type OwnershipTerm = NonNullable<CatalogApp["developer"]>["ownership"][number];

const whenUnclaimed = {
	delete: () => "If you don’t, HoBo deletes it.",
	"provider-deletes": (provider: string) =>
		`If you don’t, ${provider} deletes it.`,
	transfer: () => "Ownership moves to your account.",
	"retain-until-provider-expiry": (provider: string) =>
		`If you don’t, it stays until ${provider} deletes it.`,
} satisfies Record<OwnershipTerm["unclaimed"], (provider: string) => string>;

function claimNote({
	provider,
	claimWithinMinutes: minutes,
	unclaimed,
}: OwnershipTerm) {
	const name = provider.charAt(0).toUpperCase() + provider.slice(1);
	const window =
		minutes > 60 && minutes % 60 === 0
			? `${minutes / 60} hours`
			: `${minutes} minutes`;
	return `${name}: claim it within ${window}. ${whenUnclaimed[unclaimed](name)}`;
}

export function developerFacts({
	developer,
}: CatalogApp): readonly (readonly [string, readonly string[]])[] {
	if (!developer) return [];
	return [
		["Start it", developer.start],
		[
			"Answers to expect",
			developer.endpoints.map(
				({ request, result }) => `${request} → ${result}`,
			),
		],
		[
			"If it fails",
			developer.failures.map(
				({ when, shows, fix }) => `${when} You see “${shows}”. ${fix}`,
			),
		],
		["Cost", [developer.cost]],
		["Moving to another provider", developer.portability],
		["If you use the hosted recipe", developer.ownership.map(claimNote)],
		["Clean up", developer.cleanup],
	];
}
