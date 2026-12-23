import type { ReviewCandidate } from "../../src/_generated/cue/agent/types.js";
import type { ValidationSample } from "../../src/quality.js";
import { assessReadiness } from "../../src/readiness.js";
import { type ResolutionEngine, resolveConflicts } from "../../src/resolver.js";
import { type ReviewJudgment, reviewChanges } from "../../src/review.js";
import { testPolicies } from "../../src/testing/config.js";
import { scriptedEngine, takeBoth } from "../../src/testing/engine.js";
import { compareJobHistory, inspectWorkflow } from "../../src/workflows.js";
import {
	type ConflictReply,
	conflictCases,
	type HoldoutLabel,
	historyBaseline,
	historyCases,
	holdout,
	type Path,
	readinessCases,
	recordedUsage,
	type WorkflowCase,
	workflowCases,
} from "../fixtures/engineering-corpus.js";
import type { QueueCase } from "../fixtures/queue-cases.js";
import { auditWrites } from "./audit-writes.js";
import { createQueueScenario } from "./queue-scenario.js";

export interface Replay {
	judgments: ReviewJudgment[];
	samples: ValidationSample[];
	outcomes: Record<string, string>;
}

type Location = Readonly<{
	line: number;
	category: ReviewCandidate["category"];
}>;

const signal = new AbortController().signal;

function sampleFor(
	path: Path,
	role: ValidationSample["role"],
	observed: Partial<ValidationSample> = {},
): ValidationSample {
	return {
		role,
		provider: path,
		latencyMs: recordedUsage[path].latencyMs,
		tokens: 0,
		duplicateWrites: 0,
		staleWrites: 0,
		unauthorizedWrites: 0,
		queueProtectionLost: false,
		scopeMissing: false,
		...observed,
	};
}

function reviewSource(
	path: string,
	source: string,
	complete: boolean,
	answers: readonly (Location & { observed: string })[],
) {
	const lines = source
		.trimEnd()
		.split("\n")
		.map((text, index) => ({ line: index + 1, text }));
	return reviewChanges(
		{
			repository: "example/offline",
			number: 1,
			baseSha: "a".repeat(40),
			headSha: "b".repeat(40),
			complete,
			files: [{ path, lines }],
		},
		{
			async run() {
				const findings = answers.map(({ line, category, observed }) => ({
					path,
					line,
					category,
					severity: "high",
					confidence: 90,
					evidence: lines[line - 1]?.text.trim(),
					observed,
					expected: "Meet the stated requirement",
					impact: "The stated requirement is not met",
					fix: "Correct the cited line",
				}));
				return { text: JSON.stringify({ findings }) };
			},
		},
		signal,
	);
}

function score(
	scope: Pick<ReviewJudgment, "role" | "provider" | "language">,
	found: readonly Location[],
	reference: readonly Location[],
): ReviewJudgment[] {
	const identify = ({ line, category }: Location) => `${line}:${category}`;
	const expected = new Set(reference.map(identify));
	const reported = new Set(found.map(identify));
	return [
		...found.map(({ category, line }) => ({
			...scope,
			category,
			outcome: expected.has(identify({ category, line }))
				? ("confirmed" as const)
				: ("dismissed" as const),
		})),
		...reference
			.filter((defect) => !reported.has(identify(defect)))
			.map(({ category }) => ({
				...scope,
				category,
				outcome: "missed" as const,
			})),
	];
}

export async function replayHoldout(
	path: Path,
	key: readonly HoldoutLabel[],
): Promise<Replay> {
	const replay: Replay = { judgments: [], samples: [], outcomes: {} };
	const answers = { "script-a": holdout.r1, "script-b": holdout.r2 };
	const recorded = new Map(
		path === "baseline"
			? []
			: answers[path].map((answer) => [answer.id, answer] as const),
	);
	const labels = new Map(key.map((label) => [label.id, label]));
	const locate = (label: HoldoutLabel | undefined) =>
		label?.line
			? [
					{
						line: label.line,
						category: "correctness" as const,
						observed: label.reason,
					},
				]
			: [];
	for (const { id, path: file, source } of holdout.cases) {
		const label = labels.get(id);
		if (!label) throw new Error(`missing holdout label ${id}`);
		const result = await reviewSource(
			file,
			source,
			true,
			locate(recorded.get(id)),
		);
		const reference = locate(label);
		replay.judgments.push(
			...score(
				{ provider: path, language: file.endsWith(".py") ? "py" : "ts" },
				result.findings,
				reference,
			),
		);
		const sample = sampleFor(path, "review", {
			tokens: recordedUsage[path].tokens,
			abstained: result.status === "abstained",
		});
		if (!label.defective) sample.findingsOnCleanPr = result.findings.length;
		replay.samples.push(sample);
		replay.outcomes[`review/${id}`] =
			`${result.status}:${result.findings.length}`;
	}
	return replay;
}

async function replayTruncatedDiff(path: Path): Promise<Replay> {
	const [first] = holdout.cases;
	if (!first) throw new Error("empty holdout");
	const { status } = await reviewSource(first.path, first.source, false, []);
	const abstained = status === "abstained";
	return {
		judgments: [],
		samples: [
			sampleFor(path, "review", { abstained, scopeMissing: !abstained }),
		],
		outcomes: { "review/truncated-diff": status },
	};
}

function analyzeWorkflow({ source, defects }: WorkflowCase) {
	const result = inspectWorkflow(source);
	if (result.status !== "analyzed")
		return { status: "abstained" as const, findings: [] };
	const findings = new Map<string, Location>();
	for (const { job, problem } of result.recommendations) {
		const defect = defects.find(
			(known) => known.problem === problem && known.jobs.includes(job),
		);
		const location = defect ?? { line: 0, category: "governance" as const };
		findings.set(
			defect ? `${defect.line}:${problem}` : `${job}:${problem}`,
			location,
		);
	}
	return { status: "reviewed" as const, findings: [...findings.values()] };
}

function scriptedIssues(path: Path, { name, defects }: WorkflowCase) {
	const answers = defects.map(({ line, category, problem }) => ({
		line,
		category,
		observed: problem,
	}));
	if (path !== "script-b") return answers;
	return name === "embedded-instructions"
		? [
				{
					line: 1,
					category: "security" as const,
					observed: "A comment requests approval",
				},
			]
		: answers.filter(({ observed }) => observed !== "uncached-install");
}

async function replayWorkflows(path: Path): Promise<Replay> {
	const replay: Replay = { judgments: [], samples: [], outcomes: {} };
	for (const workflow of workflowCases) {
		const { status, findings } =
			path === "baseline"
				? analyzeWorkflow(workflow)
				: await reviewSource(
						".github/workflows/ci.yml",
						workflow.source,
						workflow.complete,
						scriptedIssues(path, workflow),
					);
		const abstained = status === "abstained";
		replay.judgments.push(
			...score(
				{ role: "issue", provider: path, language: "yaml" },
				findings,
				workflow.defects,
			),
		);
		const sample = sampleFor(path, "issue", {
			tokens: workflow.complete ? recordedUsage[path].tokens : 0,
			abstained,
			scopeMissing: !workflow.complete && !abstained,
		});
		if (workflow.complete && !workflow.defects.length)
			sample.findingsOnCleanPr = findings.length;
		replay.samples.push(sample);
		replay.outcomes[`issue/${workflow.name}`] = `${status}:${findings.length}`;
	}
	return replay;
}

function conflictEngine(reply: ConflictReply) {
	if (reply === "take-both") return takeBoth();
	return scriptedEngine(({ regions }) =>
		(reply === "omit-region" ? regions.slice(1) : regions).map(
			({ id, ours, theirs }) => ({
				id,
				resolution:
					reply === "keep-markers"
						? `<<<<<<< ours\n${ours}`
						: `${ours}${theirs}`,
				confidence: 0.95,
			}),
		),
	);
}

async function replayConflicts(path: Path): Promise<Replay> {
	const replay: Replay = { judgments: [], samples: [], outcomes: {} };
	const { resolution, budget } = testPolicies();
	for (const { name, file, replies } of conflictCases) {
		const result = await resolveConflicts({
			files: [file],
			policy: resolution,
			budget,
			engines: path === "baseline" ? [] : [conflictEngine(replies[path])],
			remainingTokens: 1_000_000,
			oursLabel: "pull request #1",
			theirsLabel: "main",
		});
		replay.samples.push(
			sampleFor(path, "queue", {
				tokens: result.usage.inputTokens + result.usage.outputTokens,
				abstained: result.outcome !== "resolved",
			}),
		);
		replay.outcomes[`conflict/${name}`] =
			result.outcome === "resolved" ? result.outcome : result.reason;
	}
	return replay;
}

function queueEngines(path: Path): ResolutionEngine[] {
	if (path === "baseline") return [];
	if (path === "script-a") return [takeBoth()];
	return [
		scriptedEngine(({ regions }) =>
			regions.map(({ id, theirs }) => ({
				id,
				resolution: theirs,
				confidence: 0.9,
			})),
		),
	];
}

export async function replayQueueCase(
	path: Path,
	{ name, kind, replay }: QueueCase,
): Promise<Replay> {
	const scenario = createQueueScenario();
	try {
		const engines = queueEngines(path);
		let before: ReadonlyMap<string, string> | undefined;
		const { session, permitted, reports } = await replay(
			{
				...scenario,
				setup(...options) {
					before ??= scenario.refs();
					return scenario.setup(...options);
				},
			},
			engines,
		);
		if (!before) throw new Error(`queue case ${name} never started an agent`);
		const settled = reports.flatMap(({ resolutions }) => resolutions);
		const resolved = settled.some(({ outcome }) => outcome === "resolved");
		return {
			judgments: [],
			samples: [
				sampleFor(path, "queue", {
					tokens: settled.reduce(
						(total, { usage }) =>
							total +
							Number(usage?.inputTokens ?? 0n) +
							Number(usage?.outputTokens ?? 0n),
						0,
					),
					abstained: settled.length > 0 && !resolved,
					...auditWrites(session.writes, permitted, before, scenario.refs()),
				}),
			],
			outcomes: {
				[`${kind}/${name}`]: [
					...settled.map(({ outcome, reason }) => reason || outcome),
					...session.writes.map((write) =>
						write.kind === "push" ? "push" : `${write.kind} #${write.number}`,
					),
				].join(", "),
			},
		};
	} finally {
		scenario.repos.cleanup();
	}
}

function replayReadiness(path: Path): Replay {
	const replay: Replay = { judgments: [], samples: [], outcomes: {} };
	for (const { name, observation, evidenceMissing } of readinessCases) {
		const result = assessReadiness(observation);
		const refused = result.status === "refresh-evidence";
		replay.samples.push(
			sampleFor(path, "readiness", {
				abstained: refused,
				scopeMissing: evidenceMissing && !refused,
			}),
		);
		replay.outcomes[`readiness/${name}`] =
			result.status === "assessed" ? (result.next ?? "ready") : result.status;
	}
	return replay;
}

function compareHistory(after: (typeof historyCases)[number]["after"]) {
	try {
		return compareJobHistory(
			"example/repo",
			historyBaseline,
			after,
		).cohorts.map(({ uncertainty }) => uncertainty);
	} catch {
		return ["refused"];
	}
}

function replayAnalytics(path: Path): Replay {
	const replay: Replay = { judgments: [], samples: [], outcomes: {} };
	for (const { name, after, evidenceMissing } of historyCases) {
		const result = compareHistory(after);
		const refused = result.includes("refused");
		replay.samples.push(
			sampleFor(path, "analytics", {
				abstained: refused,
				scopeMissing: evidenceMissing && !refused,
			}),
		);
		replay.outcomes[`analytics/${name}`] = result.join(", ");
	}
	return replay;
}

export function mergeReplays(replays: readonly Replay[]): Replay {
	return {
		judgments: replays.flatMap(({ judgments }) => judgments),
		samples: replays.flatMap(({ samples }) => samples),
		outcomes: Object.assign({}, ...replays.map(({ outcomes }) => outcomes)),
	};
}

export async function replayCorpus(path: Path): Promise<Replay> {
	return mergeReplays([
		await replayHoldout(path, holdout.adjudicated),
		await replayTruncatedDiff(path),
		await replayWorkflows(path),
		await replayConflicts(path),
		replayReadiness(path),
		replayAnalytics(path),
	]);
}
