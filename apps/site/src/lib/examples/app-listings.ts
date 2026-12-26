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
import { isApp } from "./live/types.js";
import { examplesWorkspaceRoot } from "./yard-deploy-source.js";

export type { CatalogApp } from "@hobo/example-try-site/app-catalog.ts";

export async function loadListings(repoRoot = examplesWorkspaceRoot()) {
	const { apps } = await loadAppCatalog(repoRoot);
	return apps.map((app) => {
		const { anchor } = app.page;
		if (!isApp(anchor))
			throw new Error(`The Examples page can’t run ${app.id} at #${anchor}.`);
		return { anchor, app };
	});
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
