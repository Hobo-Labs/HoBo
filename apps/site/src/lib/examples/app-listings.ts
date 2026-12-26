import {
	executionLabels,
	executionStatus,
	type ParsedExecutionEvidence,
} from "@hobo/core/execution-evidence";
import {
	type CatalogApp,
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
		? `${evidence.availability === "available" ? "Live" : executionLabels[evidence.availability]}, last tested on ${evidence.run.date}, revision ${evidence.run.revision.slice(0, 12)}`
		: executionLabels[executionStatus(evidence, 0)];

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
