import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import {
	asList,
	asObject,
	asText,
	type JsonObject,
	type JsonValue,
} from "../ci/attestation.mts";
import type { GithubWriteTarget } from "../ci/ci-health.mts";
import {
	gitRepo,
	requiredClosure,
	type SparseRepo,
	shellReferences,
} from "../lib/required-closure.mts";
import { workflowDocument } from "../lib/workflow-job-steps.mts";
import {
	ACTION_PATH,
	actionDirectory,
	actionSteps,
	LOCAL_ACTION,
} from "./sparse-checkout-closure.mts";

const PERMISSIONS = {
	issue: "issues",
	"pull request": "pull-requests",
	"workflow run": "actions",
	"git object": "contents",
	release: "contents",
	nothing: undefined,
} as const satisfies Record<GithubWriteTarget, string | undefined>;
const TARGETS = new Map<string, string | undefined>(
	Object.entries(PERMISSIONS),
);

const DECLARED = /\bwrites:\s*"([^"]+)"/gu;
const UNDECLARED =
	/\bmethod:\s*"(?:POST|PATCH|PUT|DELETE)"(?=\s*[,}])(?!\s*,\s*writes:\s*")/u;
const CALLS_GITHUB =
	/api\.github\.com|GITHUB_API_URL|githubApiAccess|\bhttp\.github\(/u;
const RUNS_ITSELF =
	/import\.meta\.url\s*===|===\s*(?:fileURLToPath\()?import\.meta\.url/u;
const SHELL = /\.(?:sh|bash)$/u;
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/u;

function runText(
	repo: SparseRepo,
	steps: readonly JsonObject[],
	directory: string,
	seen: ReadonlySet<string>,
): string {
	return steps
		.map((step) => {
			const run = asText(step.run);
			if (run !== undefined)
				return run.replace(ACTION_PATH, directory).replace(/\S+/gu, (word) => {
					const path = posix.normalize(word.replace(/^["']|["']$/gu, ""));
					return repo.files.has(path) ? path : word;
				});
			const uses = asText(step.uses) ?? "";
			const action = actionDirectory(uses);
			return LOCAL_ACTION.test(uses) && !seen.has(action)
				? runText(
						repo,
						actionSteps(repo, action),
						action,
						new Set([...seen, action]),
					)
				: "";
		})
		.join("\n");
}

function mayWrite(
	permissions: JsonValue | undefined,
	permission: string,
): boolean {
	return (
		asText(permissions) === "write-all" ||
		asText(asObject(permissions)?.[permission]) === "write"
	);
}

function jobFindings(
	repo: SparseRepo,
	where: string,
	steps: readonly JsonObject[],
	permissions: JsonValue | undefined,
): readonly string[] {
	const roots = shellReferences(
		repo,
		runText(repo, steps, ".", new Set()),
	).filter((path) => path.startsWith("scripts/") || SHELL.test(path));
	return [...requiredClosure(repo, roots)].flatMap(([path, neededBy]) => {
		if (!path.startsWith("scripts/")) return [];
		const source = repo.read(path) ?? "";
		const started = neededBy === "run step" || SHELL.test(neededBy);
		if (!started && RUNS_ITSELF.test(source)) return [];
		const undeclared =
			CALLS_GITHUB.test(source) && UNDECLARED.test(source)
				? [
						`${path}: a GitHub API write does not say what it writes; add writes to the request (GithubWrite in scripts/ci/ci-health.mts)`,
					]
				: [];
		const targets = new Set(
			[...source.matchAll(DECLARED)].map(([, target = ""]) => target),
		);
		return [
			...undeclared,
			...[...targets].flatMap((target) => {
				const permission = TARGETS.get(target);
				return permission === undefined || mayWrite(permissions, permission)
					? []
					: [
							`${where} reaches ${path}, which writes to a ${target}, but the job has no ${permission}: write permission`,
						];
			}),
		];
	});
}

export function writePermissionFindings(repo: SparseRepo): readonly string[] {
	const findings = [...repo.files]
		.filter((file) => WORKFLOW.test(file))
		.flatMap((file) => {
			const document = workflowDocument(repo.read(file) ?? "");
			return Object.entries(asObject(document.jobs) ?? {}).flatMap(
				([id, value]) => {
					const job = asObject(value) ?? {};
					return jobFindings(
						repo,
						`${posix.basename(file)}: job ${id}`,
						(asList(job.steps) ?? []).map((step) => asObject(step) ?? {}),
						job.permissions ?? document.permissions,
					);
				},
			);
		});
	return [...new Set(findings)];
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	const findings = writePermissionFindings(
		gitRepo(join(import.meta.dirname, "..", "..")),
	);
	for (const finding of findings) console.error(finding);
	console.log(`workflow write permissions: ${findings.length} missing`);
	if (findings.length > 0) process.exitCode = 1;
}
