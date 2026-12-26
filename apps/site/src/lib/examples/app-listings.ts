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
