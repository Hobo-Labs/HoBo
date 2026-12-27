import { readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import {
	asBoolean,
	asList,
	asObject,
	asText,
	type JsonObject,
	type JsonValue,
	parseJson,
} from "../ci/attestation.mts";
import {
	gitRepo,
	requiredClosure,
	type SparseRepo,
	shellCode,
	shellPaths,
} from "../lib/required-closure.mts";
import { workflowDocument } from "../lib/workflow-job-steps.mts";
import {
	createCommandReader,
	eagerImports,
	filteredPackages,
	importProblems,
	installedPackages,
	type JobState,
	workspaceGraph,
} from "./job-import-state.mts";

export type SparseSpec = Readonly<{
	cone: boolean;
	patterns: readonly string[];
}>;

type ConditionalPattern = Readonly<{ condition: string; pattern: string }>;

export type SparseMount = Readonly<{
	path: string;
	spec: SparseSpec;
	conditional?: readonly ConditionalPattern[];
}>;

export type SparseFinding = Readonly<{
	kind: "checkout" | "import";
	workflow: string;
	job: string;
	mount: string;
	missing: string;
	neededBy: string;
}>;

export type SkippedJob = Readonly<{
	workflow: string;
	job: string;
	reason: string;
}>;

type JobVerdict =
	| Readonly<{ kind: "skipped"; reason: string }>
	| Readonly<{ kind: "checked"; findings: readonly SparseFinding[] }>;

export type WorkflowScan = Readonly<{
	checked: readonly string[];
	skipped: readonly SkippedJob[];
	findings: readonly SparseFinding[];
}>;

type LaneScan = Pick<WorkflowScan, "checked" | "findings">;

const LANE = /^scripts\/ci\/lanes\/[^/]+\.json$/u;
const CHECKS_OUT =
	/uses:\s*actions\/checkout@|\bgit\b[^\n]*\b(?:checkout|sparse-checkout|fetch|clone)\b|repo-checkout\.mts/u;
export const LOCAL_ACTION = /^(?:\.|\$)\//u;
export const ACTION_PATH =
	/\$\{?GITHUB_ACTION_PATH\}?|\$\{\{\s*github\.action_path\s*\}\}/gu;
const ENV_REFERENCE = /\$\{\{\s*env\.(\w+)\s*\}\}/gu;
const CONDITIONAL_PATTERN =
	/^\$\{\{\s*(.+?)\s*&&\s*'([^']+)'\s*\|\|\s*''\s*\}\}$/u;
const WHOLE_TREE: SparseSpec = { cone: true, patterns: [""] };

function globToRegExp(glob: string): RegExp {
	let source = "";
	for (let index = 0; index < glob.length; index += 1) {
		const char = glob[index] ?? "";
		if (char === "*" && glob[index + 1] === "*") {
			source += ".*";
			index += 1;
			if (glob[index + 1] === "/") index += 1;
		} else if (char === "*") source += "[^/]*";
		else if (char === "?") source += "[^/]";
		else source += char.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
	}
	return new RegExp(`^${source}$`, "u");
}

function patternMatches(pattern: string, path: string): boolean {
	const directory = pattern.endsWith("/");
	const body = pattern.replace(/^\//u, "").replace(/\/$/u, "");
	const anchored = pattern.startsWith("/") || body.includes("/");
	const target = globToRegExp(body);
	const segments = path.split("/");
	const candidates: string[] = [];
	if (anchored)
		for (let end = 1; end <= segments.length; end += 1)
			candidates.push(segments.slice(0, end).join("/"));
	else
		for (let start = 0; start < segments.length; start += 1)
			for (let end = start + 1; end <= segments.length; end += 1)
				candidates.push(segments.slice(start, end).join("/"));
	return candidates.some((candidate) => {
		if (!target.test(candidate)) return false;
		return !directory || candidate !== path;
	});
}

export function sparseCovers(spec: SparseSpec, path: string): boolean {
	if (spec.cone) {
		const parent = posix.dirname(path);
		if (parent === ".") return true;
		return spec.patterns.some((raw) => {
			const cone = raw.replace(/^\/+|\/+$/gu, "");
			if (cone === "") return true;
			if (path.startsWith(`${cone}/`)) return true;
			return cone === parent || cone.startsWith(`${parent}/`);
		});
	}
	let included = false;
	for (const raw of spec.patterns) {
		const negated = raw.startsWith("!");
		const pattern = negated ? raw.slice(1) : raw;
		if (patternMatches(pattern, path)) included = !negated;
	}
	return included;
}

type Environment = Readonly<Record<string, string>>;

function environment(value: JsonValue | undefined): Environment {
	return Object.fromEntries(
		Object.entries(asObject(value) ?? {}).map(([name, entry]) => [
			name,
			asText(entry) ?? "",
		]),
	);
}

function patternsOf(
	value: JsonValue | undefined,
	env: Environment = {},
): string[] {
	return (asText(value) ?? "")
		.replace(ENV_REFERENCE, (reference, name: string) => env[name] ?? reference)
		.split("\n")
		.map((line) => line.trim())
		.filter(
			(line) => line !== "" && !line.startsWith("#") && !line.includes("${{"),
		);
}

function conditionalPatterns(
	value: JsonValue | undefined,
): readonly ConditionalPattern[] {
	return (asText(value) ?? "").split("\n").flatMap((line) => {
		const [, condition, pattern] = CONDITIONAL_PATTERN.exec(line.trim()) ?? [];
		return condition === undefined || pattern === undefined
			? []
			: [{ condition, pattern }];
	});
}

function specUnder(mount: SparseMount, condition: string): SparseSpec {
	const extra = (mount.conditional ?? [])
		.filter((entry) => condition.includes(entry.condition))
		.map((entry) => entry.pattern);
	return extra.length === 0
		? mount.spec
		: { ...mount.spec, patterns: [...extra, ...mount.spec.patterns] };
}

function isCheckout(step: JsonObject): boolean {
	return (asText(step.uses) ?? "").startsWith("actions/checkout@");
}

function checkoutMount(
	step: JsonObject,
	env: Environment,
): SparseMount | "foreign" {
	const inputs = asObject(step.with) ?? {};
	const repository = asText(inputs.repository);
	if (repository !== undefined && repository !== "${{ github.repository }}")
		return "foreign";
	const path = posix.normalize(asText(inputs.path) ?? ".").replace(/\/$/u, "");
	const patterns = patternsOf(inputs["sparse-checkout"], env);
	if (patterns.length === 0) return { path, spec: WHOLE_TREE };
	const cone = asBoolean(inputs["sparse-checkout-cone-mode"]) ?? true;
	return {
		path,
		spec: { cone, patterns },
		conditional: conditionalPatterns(inputs["sparse-checkout"]),
	};
}

export function actionDirectory(uses: string): string {
	return posix.normalize(uses.replace(LOCAL_ACTION, ""));
}

function actionText(repo: SparseRepo, dir: string): string {
	return (
		repo.read(`${dir}/action.yml`) ?? repo.read(`${dir}/action.yaml`) ?? ""
	);
}

function stepsOf(value: JsonValue | undefined): readonly JsonObject[] {
	return (asList(value) ?? []).map((step) => asObject(step) ?? {});
}

export function actionSteps(
	repo: SparseRepo,
	dir: string,
): readonly JsonObject[] {
	const text = actionText(repo, dir);
	if (text === "") return [];
	return stepsOf(asObject(workflowDocument(text).runs)?.steps);
}

function localActionChecksOut(repo: SparseRepo, dir: string): boolean {
	const code = actionText(repo, dir)
		.split("\n")
		.filter((line) => !/^\s*#/u.test(line))
		.join("\n");
	return CHECKS_OUT.test(code);
}

function underMount(mount: SparseMount, path: string): string | undefined {
	if (mount.path === ".") return path;
	return path.startsWith(`${mount.path}/`)
		? path.slice(mount.path.length + 1)
		: undefined;
}

function mountFor(
	mounts: readonly SparseMount[],
	path: string,
): Readonly<{ mount: SparseMount; inside: string }> | undefined {
	const ordered = [...mounts].sort((a, b) => b.path.length - a.path.length);
	for (const mount of ordered) {
		const inside = underMount(mount, path);
		if (inside !== undefined) return { mount, inside };
	}
	return undefined;
}

function createJobScanner(repo: SparseRepo) {
	const graph = workspaceGraph(repo);
	const commandsOf = createCommandReader(repo, graph);
	const closures = new Map<string, ReadonlyMap<string, string>>();
	const eager = new Map<string, ReturnType<typeof eagerImports>>();

	const closureOf = (path: string) => {
		const cached = closures.get(path);
		if (cached) return cached;
		const closure = requiredClosure(repo, [path]);
		closures.set(path, closure);
		return closure;
	};
	const importsOf = (path: string) => {
		const cached = eager.get(path);
		if (cached) return cached;
		const result = eagerImports(repo, graph, path);
		eager.set(path, result);
		return result;
	};

	function scanJob(
		workflow: string,
		jobId: string,
		job: JsonObject,
		workflowEnv: Environment,
	): JobVerdict {
		const env = { ...workflowEnv, ...environment(job.env) };
		const mounts = new Map<string, SparseMount>();
		const state: JobState = { installed: new Set(), built: new Set() };
		const findings: SparseFinding[] = [];
		const defaults = asObject(asObject(job.defaults)?.run);
		const jobCwd = asText(defaults?.["working-directory"]) ?? ".";
		let unknownCheckout: string | undefined;

		const covered = (path: string, condition: string) => {
			const mount = mounts.get(".");
			return (
				mount !== undefined && sparseCovers(specUnder(mount, condition), path)
			);
		};

		function checkCheckout(text: string, cwd: string, condition: string): void {
			for (const path of shellPaths(text, cwd)) {
				const located = mountFor([...mounts.values()], path);
				if (!located || !repo.files.has(located.inside)) continue;
				const spec = specUnder(located.mount, condition);
				for (const [needed, by] of closureOf(located.inside)) {
					if (sparseCovers(spec, needed)) continue;
					findings.push({
						kind: "checkout",
						workflow,
						job: jobId,
						mount: located.mount.path,
						missing: needed,
						neededBy: by === "run step" ? `run: ${located.inside}` : by,
					});
				}
			}
		}

		function runText(
			text: string,
			cwd: string,
			condition: string,
			active: ReadonlySet<string>,
		): void {
			if (active.has(text)) return;
			const nested = new Set([...active, text]);
			checkCheckout(text, cwd, condition);
			for (const command of commandsOf(shellCode(text), cwd))
				switch (command.kind) {
					case "text":
						if (command.path === undefined || covered(command.path, condition))
							runText(command.text, command.cwd, condition, nested);
						break;
					case "script":
						if (!covered(command.path, condition)) break;
						for (const problem of importProblems(
							importsOf(command.path),
							state,
						))
							findings.push({
								kind: "import",
								workflow,
								job: jobId,
								mount: ".",
								...problem,
							});
						break;
					case "install":
						for (const name of installedPackages(graph, command.filters))
							state.installed.add(name);
						break;
					case "build":
						for (const name of filteredPackages(
							graph,
							command.filters,
							command.itself,
						))
							state.built.add(name);
						break;
					case "own-build":
						state.built.add(command.name);
						break;
				}
		}

		function runAction(step: JsonObject, dir: string, condition: string): void {
			const inputs = asObject(step.with) ?? {};
			const checkout = posix.basename(dir);
			if (checkout === "hobo-checkout" || checkout === "hobo-repo-checkout") {
				const patterns = patternsOf(inputs["sparse-paths"], env);
				mounts.set(".", {
					path: ".",
					spec:
						checkout === "hobo-checkout"
							? { cone: true, patterns }
							: WHOLE_TREE,
				});
				return;
			}
			if (localActionChecksOut(repo, dir)) unknownCheckout ??= dir;
			const workspace = asText(inputs["release-workspace"]);
			if (checkout === "deps-layer" && workspace !== undefined)
				for (const name of installedPackages(graph, [".", `${workspace}...`]))
					state.installed.add(name);
			else runSteps(actionSteps(repo, dir), condition, dir);
		}

		function runSteps(
			steps: readonly JsonObject[],
			enclosing: string,
			actionDir?: string,
		): void {
			for (const step of steps) {
				const condition = `${enclosing} ${asText(step.if) ?? ""}`;
				if (isCheckout(step)) {
					const mount = checkoutMount(step, env);
					if (mount !== "foreign") mounts.set(mount.path, mount);
					continue;
				}
				const uses = asText(step.uses) ?? "";
				if (LOCAL_ACTION.test(uses)) {
					runAction(step, actionDirectory(uses), condition);
					continue;
				}
				const run = asText(step.run);
				if (run === undefined || mounts.size === 0) continue;
				runText(
					run.replace(ACTION_PATH, actionDir ?? "$&"),
					posix.normalize(asText(step["working-directory"]) ?? jobCwd),
					condition,
					new Set(),
				);
			}
		}

		runSteps(stepsOf(job.steps), "");
		if (unknownCheckout !== undefined)
			return {
				kind: "skipped",
				reason: `the local action ${unknownCheckout} checks out on its own`,
			};
		if (mounts.size === 0) return { kind: "skipped", reason: "no checkout" };
		return { kind: "checked", findings };
	}

	function scanDocument(workflow: string, text: string): WorkflowScan {
		const document = workflowDocument(text);
		const checked: string[] = [];
		const skipped: SkippedJob[] = [];
		const findings = new Map<string, SparseFinding>();
		for (const [jobId, value] of Object.entries(
			asObject(document.jobs) ?? {},
		)) {
			const result = scanJob(
				workflow,
				jobId,
				asObject(value) ?? {},
				environment(document.env),
			);
			if (result.kind === "skipped") {
				skipped.push({ workflow, job: jobId, reason: result.reason });
				continue;
			}
			checked.push(`${workflow}#${jobId}`);
			for (const finding of result.findings)
				findings.set(
					`${finding.job}\0${finding.mount}\0${finding.missing}`,
					finding,
				);
		}
		return { checked, skipped, findings: [...findings.values()] };
	}

	function scanLane(path: string, installs: boolean): readonly SparseFinding[] {
		const steps: JsonObject[] = [
			{ uses: "actions/checkout@lane" },
			...(installs ? [{ run: "pnpm install" }] : []),
			{ run: `bash ${path}` },
		];
		const verdict = scanJob(path, posix.basename(path, ".sh"), { steps }, {});
		return verdict.kind === "checked" ? verdict.findings : [];
	}

	return { scanDocument, scanLane };
}

export function scanWorkflow(
	repo: SparseRepo,
	workflow: string,
	text: string,
): WorkflowScan {
	return createJobScanner(repo).scanDocument(workflow, text);
}

export function scanLanes(repo: SparseRepo): LaneScan {
	const { scanLane } = createJobScanner(repo);
	const lanes = [...repo.files]
		.filter((path) => LANE.test(path))
		.sort()
		.map((declaration) => {
			const lane = asObject(parseJson(repo.read(declaration) ?? "{}"));
			const installs = asBoolean(asObject(lane?.needs)?.install) ?? false;
			return { script: declaration.replace(/json$/u, "sh"), installs };
		});
	return {
		checked: lanes.map(({ script }) => script),
		findings: lanes.flatMap(({ script, installs }) =>
			scanLane(script, installs),
		),
	};
}

export function scanRepository(root: string): WorkflowScan {
	const repo = gitRepo(root);
	const dir = ".github/workflows";
	const { scanDocument } = createJobScanner(repo);
	const scans = readdirSync(join(root, dir))
		.filter((name) => /\.ya?ml$/u.test(name))
		.sort()
		.map((name) =>
			scanDocument(`${dir}/${name}`, repo.read(`${dir}/${name}`) ?? ""),
		);
	const lanes = scanLanes(repo);
	return {
		checked: [...scans.flatMap((scan) => scan.checked), ...lanes.checked],
		skipped: scans.flatMap((scan) => scan.skipped),
		findings: [...scans, lanes].flatMap((scan) => scan.findings),
	};
}

export function formatFinding(finding: SparseFinding): string {
	const where =
		finding.mount === "." ? "" : ` (checkout path ${finding.mount})`;
	if (finding.kind === "import")
		return `${finding.workflow} job ${finding.job}${where}: ${finding.neededBy} cannot load ${finding.missing}`;
	return `${finding.workflow} job ${finding.job}${where}: sparse-checkout misses ${finding.missing}, needed by ${finding.neededBy}`;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	const scan = scanRepository(join(import.meta.dirname, "..", ".."));
	for (const finding of scan.findings) console.error(formatFinding(finding));
	console.log(
		`sparse-checkout closure: ${scan.checked.length} jobs checked, ${scan.findings.length} missing paths`,
	);
	if (scan.findings.length > 0) process.exitCode = 1;
}
