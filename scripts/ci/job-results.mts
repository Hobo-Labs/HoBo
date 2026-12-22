import { workflowDocument } from "../lib/workflow-job-steps.mts";
import { asList, asObject, asText, type JsonValue } from "./attestation.mts";
import {
	type ContextLookup,
	type ExprValue,
	prepareExpression,
	truthy,
} from "./attested-jobs.mts";

export type JobResult = "success" | "failure" | "cancelled" | "skipped";

export type WorkflowNode = Readonly<{
	needs: readonly string[];
	condition: string | undefined;
	job: Readonly<Record<string, JsonValue>>;
}>;

export type NeedsGraph = ReadonlyMap<string, WorkflowNode>;

const STATUS_CALL = /\b(?:always|success|failure|cancelled)\s*\(\s*\)/iu;
const OPTS_OUT_OF_PROPAGATION = /\balways\s*\(\s*\)|!\s*cancelled\s*\(\s*\)/iu;

function needsOf(value: JsonValue | undefined): readonly string[] {
	const single = asText(value);
	if (single !== undefined) return [single];
	return (asList(value) ?? []).map((entry) => asText(entry) ?? "");
}

function conditionOf(value: JsonValue | undefined): string | undefined {
	if (value === undefined || value === null) return undefined;
	const text = asText(value) ?? JSON.stringify(value);
	const embedded = /^\s*\$\{\{([\s\S]*)\}\}\s*$/u.exec(text);
	return (embedded?.[1] ?? text).trim();
}

export function needsGraph(workflowText: string): NeedsGraph {
	const jobs = asObject(workflowDocument(workflowText).jobs) ?? {};
	return new Map(
		Object.entries(jobs).map(([id, entry]) => {
			const job = asObject(entry) ?? {};
			return [
				id,
				{ needs: needsOf(job.needs), condition: conditionOf(job.if), job },
			];
		}),
	);
}

export function ancestorsOf(
	graph: NeedsGraph,
	id: string,
): ReadonlySet<string> {
	const found = new Set<string>();
	const visit = (job: string): void => {
		for (const need of graph.get(job)?.needs ?? []) {
			if (found.has(need)) continue;
			found.add(need);
			visit(need);
		}
	};
	visit(id);
	return found;
}

export function optsOutOfPropagation(condition: string | undefined): boolean {
	return OPTS_OUT_OF_PROPAGATION.test(condition ?? "");
}

export function skippableJobs(graph: NeedsGraph): ReadonlySet<string> {
	const skippable = new Set<string>();
	for (const id of graph.keys()) {
		const node = graph.get(id);
		if (
			node?.condition !== undefined ||
			[...ancestorsOf(graph, id)].some(
				(ancestor) => graph.get(ancestor)?.condition !== undefined,
			)
		)
			skippable.add(id);
	}
	return skippable;
}

export type JobOutcome = Readonly<{
	result: "success" | "failure" | "cancelled";
	outputs?: Readonly<Record<string, string>>;
}>;

export type Settled = Readonly<{
	result: JobResult;
	outputs: Readonly<Record<string, string>>;
}>;

export type RunScenario = Readonly<{
	runCancelled: boolean;
	context: (path: string) => ExprValue;
	outcome: (id: string, settled: ReadonlyMap<string, Settled>) => JobOutcome;
}>;

export function topologicalOrder(graph: NeedsGraph): readonly string[] {
	const order: string[] = [];
	const placed = new Set<string>();
	while (placed.size < graph.size) {
		const ready = [...graph.entries()].filter(
			([id, node]) =>
				!placed.has(id) && node.needs.every((need) => placed.has(need)),
		);
		if (ready.length === 0)
			throw new Error(`needs graph has a cycle or an unknown job`);
		for (const [id] of ready) {
			placed.add(id);
			order.push(id);
		}
	}
	return order;
}

export function needsLookup(
	settled: ReadonlyMap<string, Settled>,
	context: (path: string) => ExprValue,
): ContextLookup {
	return (path) => {
		const need =
			/^needs\.([A-Za-z0-9_-]+)\.(result|outputs\.([A-Za-z0-9_-]+))$/u.exec(
				path,
			);
		if (need) {
			const job = settled.get(need[1] ?? "");
			if (job === undefined)
				throw new Error(`${path} names a job that has not finished`);
			return need[3] === undefined ? job.result : (job.outputs[need[3]] ?? "");
		}
		return context(path);
	};
}

export function settleRun(
	graph: NeedsGraph,
	scenario: RunScenario,
): ReadonlyMap<string, Settled> {
	return prepareRun(graph)(scenario);
}

export function prepareRun(graph: NeedsGraph) {
	const jobs = topologicalOrder(graph).map((id) => {
		const node = graph.get(id);
		if (!node) throw new Error(`Unknown job ${id}`);
		const condition = node.condition ?? "success()";
		return {
			id,
			ancestors: [...ancestorsOf(graph, id)],
			root: node.needs.length === 0,
			always: /\balways\s*\(\s*\)/iu.test(condition),
			evaluate: prepareExpression(
				STATUS_CALL.test(condition) ? condition : `success() && (${condition})`,
			),
		};
	});
	return (scenario: RunScenario): ReadonlyMap<string, Settled> => {
		const settled = new Map<string, Settled>();
		const lookup = needsLookup(settled, scenario.context);
		const status = new Map([
			["always", true],
			["cancelled", scenario.runCancelled],
		]);
		for (const { id, ancestors, root, always, evaluate } of jobs) {
			status.set(
				"success",
				(root || !scenario.runCancelled) &&
					ancestors.every(
						(ancestor) => settled.get(ancestor)?.result === "success",
					),
			);
			status.set(
				"failure",
				ancestors.some(
					(ancestor) => settled.get(ancestor)?.result === "failure",
				),
			);
			if (!truthy(evaluate(lookup, status))) {
				settled.set(id, { result: "skipped", outputs: {} });
				continue;
			}
			if (scenario.runCancelled && !always) {
				settled.set(id, { result: "cancelled", outputs: {} });
				continue;
			}
			const outcome = scenario.outcome(id, settled);
			settled.set(id, {
				result: outcome.result,
				outputs: outcome.result === "success" ? (outcome.outputs ?? {}) : {},
			});
		}
		return settled;
	};
}
