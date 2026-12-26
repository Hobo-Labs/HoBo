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
	type CommunityApp,
	loadAppCatalog,
} from "@hobo/example-try-site/app-catalog.ts";
import { loadExamplesCatalog } from "./catalog.js";
import { isPlace } from "./live/pool.js";
import { type App, isApp } from "./live/types.js";
import { examplesWorkspaceRoot } from "./yard-deploy-source.js";

export type {
	CatalogApp,
	CommunityApp,
} from "@hobo/example-try-site/app-catalog.ts";

export async function loadListings(repoRoot = examplesWorkspaceRoot()) {
	const { apps, community } = await loadAppCatalog(repoRoot);
	return splitListings(apps, community);
}

const routeAnchors: ReadonlySet<string> = new Set(["ci", "gateway", "sandbox"]);

export function splitListings(
	apps: readonly CatalogApp[],
	community: readonly CommunityApp[] = [],
) {
	for (const { id } of community)
		if (isApp(id) || routeAnchors.has(id))
			throw new Error(`The Examples page already uses #${id}.`);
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
	return { runnable, described, community };
}

export async function publishedCatalog(repoRoot = examplesWorkspaceRoot()) {
	const [{ schemaVersion, apps, community }, examples] = await Promise.all([
		loadAppCatalog(repoRoot),
		loadExamplesCatalog(repoRoot),
	]);
	const builds = new Map(examples.map((example) => [example.id, example]));
	return {
		schemaVersion,
		apps: apps.map((app) => ({ ...app, example: builds.get(app.id) })),
		community,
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
}: Pick<
	CatalogTarget,
	"id" | "evidence" | "version" | "run"
>): readonly RunNote[] {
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

export type Fact = readonly [string, readonly (string | RunNote)[]];

type Choice = Pick<
	CatalogApp["setup"][number],
	"question" | "options" | "standard"
>;

export const choiceFact = ({ question, options, standard }: Choice): Fact => [
	question,
	options.map((option) =>
		option === standard ? `${option} (default)` : option,
	),
];

export const targetFact = (
	targets: readonly Pick<
		CatalogTarget,
		"id" | "name" | "evidence" | "version" | "run"
	>[],
): Fact => [
	"Where it runs",
	targets.flatMap((target) => [
		`${target.name}: ${evidenceNote(target.evidence)}`,
		...runNotes(target),
	]),
];

export const COMMUNITY_STATUS = "Not verified by HoBo";

export function communityFacts(app: CommunityApp): readonly Fact[] {
	const targetName = (target: string) =>
		app.targets.find(({ id }) => id === target)?.name;
	return [
		["What you need", app.requirements],
		["Install it", [app.commands.start]],
		["Try first", app.firstUse],
		[
			"What you get",
			app.outputs.map(({ name, use, reference }) =>
				reference ? `${name}: ${use} ${reference}` : `${name}: ${use}`,
			),
		],
		["What happens to your data", app.data.map(dataNote)],
		...app.settings.map(choiceFact),
		targetFact(app.targets),
		[
			"Health check",
			app.health.map(
				({ target, path, status }) =>
					`${targetName(target)}: ${path} answers ${status}`,
			),
		],
		["Credentials you add", app.credentials.map(secretNote)],
		["Secrets made for this install", app.generatedSecrets.map(secretNote)],
		["Remove it", [app.commands.remove]],
		["Removal deletes", app.teardown.removes],
		["Removal keeps", app.teardown.keeps],
	];
}

const dataNote = ({ what, goes }: CommunityApp["data"][number]) =>
	`${what}: ${goes}`;
const secretNote = ({
	reference,
	purpose,
}: CommunityApp["credentials"][number]) => `${reference}: ${purpose}`;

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
