import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import {
	asBoolean,
	asList,
	asObject,
	asText,
	type JsonObject,
	type JsonValue,
} from "../ci/attestation.mts";
import {
	type RootImports,
	readRootImports,
	relativeSpecifier,
} from "../lib/root-imports.mts";
import { workflowDocument } from "../lib/workflow-job-steps.mts";

export type SparseRepo = Readonly<{
	files: ReadonlySet<string>;
	read: (path: string) => string | undefined;
}>;

export type SparseSpec = Readonly<{
	cone: boolean;
	patterns: readonly string[];
}>;

export type SparseMount = Readonly<{ path: string; spec: SparseSpec }>;

export type SparseFinding = Readonly<{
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

const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const SHELL = /\.(?:sh|bash)$/u;
const RUN_TOKEN =
	/(?:\$\{\{\s*github\.workspace\s*\}\}\/|\$\{?GITHUB_WORKSPACE\}?\/)?(?:\.{1,2}\/)?[\w@.-]+(?:\/[\w@.-]+)*/gu;
const WORKSPACE_PREFIX =
	/^(?:\$\{\{\s*github\.workspace\s*\}\}\/|\$\{?GITHUB_WORKSPACE\}?\/)/u;
const STATIC_IMPORT =
	/\b(import|export)\s+(type\s+)?(?:[^'"`;]*?\s+from\s*)?(["'])([^"'\n]+)\3/gu;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*(["'])([^"'\n]+)\1\s*\)/gu;
const FILE_RELATIVE_CALL =
	/\b(?:join|resolve)\(\s*(?:import\.meta\.dirname|__dirname)\s*,([^()]*)\)/gu;
const MODULE_URL =
	/\bnew\s+URL\(\s*(["'`])([^"'`$\n]+)\1\s*,\s*import\.meta\.url\s*\)/gu;
const CWD_READ =
	/\b(read(?:File|FileSync|Text|Json|JsonFile)?)\(\s*(["'`])([^"'`$\n]+)\2/gu;
const MESSAGE = /\b(?:echo|printf)\b[^;|&\n]*/gu;
const ASSIGNMENT =
	/^\s*(?:export\s+|local\s+)?(\w+)=["']?([\w@./-]+)["']?\s*$/gmu;
const EXISTENCE_TEST =
	/(?:^|\s)-[efdrsxL]\s+["']?(\$\{?\w+\}?|[\w@./-]+)["']?/gmu;
const CHECKS_OUT =
	/uses:\s*actions\/checkout@|\bgit\b[^\n]*\b(?:checkout|sparse-checkout|fetch|clone)\b|repo-checkout\.mts/u;
const LOCAL_ACTION = /^(?:\.|\$)\//u;
const LINE_COMMENT = /(^|[^:\\])\/\/.*$/gmu;
const BLOCK_COMMENT = /\/\*[\s\S]*?\*\//gu;
const LOADER_SWAPS = new Map([
	[".js", [".ts", ".tsx"]],
	[".mjs", [".mts"]],
	[".cjs", [".cts"]],
]);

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

function stripComments(source: string): string {
	return source.replace(BLOCK_COMMENT, "").replace(LINE_COMMENT, "$1");
}

function resolveModule(
	repo: SparseRepo,
	from: string,
	specifier: string,
): string | undefined {
	if (!specifier.startsWith("./") && !specifier.startsWith("../"))
		return undefined;
	const path = posix.normalize(posix.join(posix.dirname(from), specifier));
	if (repo.files.has(path)) return path;
	const extension = posix.extname(path);
	for (const swap of LOADER_SWAPS.get(extension) ?? []) {
		const swapped = `${path.slice(0, -extension.length)}${swap}`;
		if (repo.files.has(swapped)) return swapped;
	}
	return path;
}

function moduleEdges(
	repo: SparseRepo,
	file: string,
	rootImports: RootImports,
): string[] {
	const source = stripComments(repo.read(file) ?? "");
	const edges: string[] = [];
	const follow = (written: string) => {
		const specifier = relativeSpecifier(rootImports, file, written);
		if (specifier !== written) edges.push("package.json");
		const resolved = resolveModule(repo, file, specifier);
		if (resolved) edges.push(resolved);
	};
	for (const match of source.matchAll(STATIC_IMPORT))
		if (match[2] === undefined) follow(match[4] ?? "");
	for (const match of source.matchAll(DYNAMIC_IMPORT)) follow(match[2] ?? "");
	return edges;
}

function literalRun(args: string): string | undefined {
	const parts: string[] = [];
	for (const arg of args.split(",")) {
		const literal = /^\s*(["'`])([^"'`$]*)\1\s*$/u.exec(arg)?.[2];
		if (literal === undefined)
			return parts.length > 0 ? parts.join("/") : undefined;
		parts.push(literal);
	}
	return parts.length > 0 ? parts.join("/") : undefined;
}

function trackedData(
	repo: SparseRepo,
	base: string,
	literal: string,
): string | undefined {
	const trimmed = literal.trim();
	if (trimmed === "" || /[\s*{]/u.test(trimmed)) return undefined;
	const path = posix.normalize(posix.join(base, trimmed));
	if (path.startsWith("../")) return undefined;
	return repo.files.has(path) && !CODE.test(path) ? path : undefined;
}

function dataFiles(repo: SparseRepo, file: string, entry: boolean): string[] {
	const source = stripComments(repo.read(file) ?? "");
	const found = new Set<string>();
	const add = (path: string | undefined) => {
		if (path !== undefined) found.add(path);
	};
	for (const [, args = ""] of source.matchAll(FILE_RELATIVE_CALL)) {
		const run = literalRun(args);
		if (run !== undefined) add(trackedData(repo, posix.dirname(file), run));
	}
	for (const [, , literal = ""] of source.matchAll(MODULE_URL))
		add(trackedData(repo, posix.dirname(file), literal));
	if (entry)
		for (const [, , , literal = ""] of source.matchAll(CWD_READ))
			add(trackedData(repo, ".", literal));
	return [...found];
}

function shellCode(text: string): string {
	return text
		.split("\n")
		.filter((line) => !/^\s*#/u.test(line))
		.map((line) => line.replace(/\s#\s.*$/u, "").replace(MESSAGE, ""))
		.join("\n");
}

function existenceTested(code: string): ReadonlySet<string> {
	const assigned = new Map<string, string>();
	for (const [, name = "", value = ""] of code.matchAll(ASSIGNMENT))
		assigned.set(name, value);
	const tested = new Set<string>();
	for (const [, operand = ""] of code.matchAll(EXISTENCE_TEST)) {
		const variable = /^\$\{?(\w+)\}?$/u.exec(operand)?.[1];
		const path = variable === undefined ? operand : assigned.get(variable);
		if (path !== undefined) tested.add(posix.normalize(path));
	}
	return tested;
}

function shellPaths(text: string, cwd: string): string[] {
	const code = shellCode(text);
	const tested = existenceTested(code);
	const found = new Set<string>();
	for (const [token] of code.matchAll(RUN_TOKEN)) {
		const bare = posix.normalize(token.replace(WORKSPACE_PREFIX, ""));
		if (tested.has(bare)) continue;
		const path = posix.normalize(posix.join(cwd, bare));
		if (!path.startsWith("../")) found.add(path);
	}
	return [...found];
}

function shellReferences(repo: SparseRepo, text: string): string[] {
	return shellPaths(text, ".").filter((path) => repo.files.has(path));
}

export function requiredClosure(
	repo: SparseRepo,
	roots: readonly string[],
): ReadonlyMap<string, string> {
	const neededBy = new Map<string, string>();
	const queue: string[] = [];
	const visit = (path: string, by: string) => {
		if (neededBy.has(path)) return;
		neededBy.set(path, by);
		queue.push(path);
	};
	const rootImports = readRootImports(repo.read("package.json"));
	const entries = new Set(roots);
	for (const root of roots) visit(root, "run step");
	while (queue.length > 0) {
		const file = queue.shift() ?? "";
		if (!repo.files.has(file)) continue;
		if (CODE.test(file)) {
			for (const edge of moduleEdges(repo, file, rootImports))
				visit(edge, file);
			for (const data of dataFiles(repo, file, entries.has(file)))
				visit(data, file);
		} else if (SHELL.test(file))
			for (const path of shellReferences(repo, repo.read(file) ?? "")) {
				entries.add(path);
				visit(path, file);
			}
	}
	return neededBy;
}

function patternsOf(value: JsonValue | undefined): string[] {
	return (asText(value) ?? "")
		.split("\n")
		.map((line) => line.trim())
		.filter(
			(line) => line !== "" && !line.startsWith("#") && !line.includes("${{"),
		);
}

function isCheckout(step: JsonObject): boolean {
	return (asText(step.uses) ?? "").startsWith("actions/checkout@");
}

function checkoutMount(step: JsonObject): SparseMount | "full" | "foreign" {
	const inputs = asObject(step.with) ?? {};
	const repository = asText(inputs.repository);
	if (repository !== undefined && repository !== "${{ github.repository }}")
		return "foreign";
	const path = posix.normalize(asText(inputs.path) ?? ".").replace(/\/$/u, "");
	const patterns = patternsOf(inputs["sparse-checkout"]);
	if (patterns.length === 0) return "full";
	const cone = asBoolean(inputs["sparse-checkout-cone-mode"]) ?? true;
	return { path, spec: { cone, patterns } };
}

function localActionChecksOut(repo: SparseRepo, uses: string): boolean {
	const dir = posix.normalize(uses.replace(LOCAL_ACTION, ""));
	const text =
		repo.read(`${dir}/action.yml`) ?? repo.read(`${dir}/action.yaml`) ?? "";
	const code = text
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

function jobFindings(
	repo: SparseRepo,
	workflow: string,
	jobId: string,
	job: JsonObject,
): JobVerdict {
	const steps = (asList(job.steps) ?? []).map((step) => asObject(step) ?? {});
	const mounts: SparseMount[] = [];
	const findings: SparseFinding[] = [];
	const defaults = asObject(asObject(asObject(job.defaults)?.run) ?? {});
	const jobCwd = asText(defaults?.["working-directory"]) ?? ".";
	for (const step of steps) {
		if (isCheckout(step)) {
			const mount = checkoutMount(step);
			if (mount === "foreign") continue;
			if (mount === "full")
				return { kind: "skipped", reason: "a full checkout of the repository" };
			mounts.push(mount);
			continue;
		}
		const uses = asText(step.uses) ?? "";
		if (LOCAL_ACTION.test(uses) && localActionChecksOut(repo, uses))
			return {
				kind: "skipped",
				reason: `the local action ${uses} checks out on its own`,
			};
		const run = asText(step.run);
		if (run === undefined || mounts.length === 0) continue;
		const cwd = posix.normalize(asText(step["working-directory"]) ?? jobCwd);
		for (const path of shellPaths(run, cwd)) {
			const located = mountFor(mounts, path);
			if (!located || !repo.files.has(located.inside)) continue;
			const closure = requiredClosure(repo, [located.inside]);
			for (const [needed, by] of closure) {
				if (sparseCovers(located.mount.spec, needed)) continue;
				findings.push({
					workflow,
					job: jobId,
					mount: located.mount.path,
					missing: needed,
					neededBy: by === "run step" ? `run: ${located.inside}` : by,
				});
			}
		}
	}
	if (mounts.length === 0)
		return { kind: "skipped", reason: "no sparse checkout" };
	return { kind: "checked", findings };
}

export function scanWorkflow(
	repo: SparseRepo,
	workflow: string,
	text: string,
): WorkflowScan {
	const document = workflowDocument(text);
	const jobs = asObject(document.jobs) ?? {};
	const checked: string[] = [];
	const skipped: SkippedJob[] = [];
	const findings = new Map<string, SparseFinding>();
	for (const [jobId, value] of Object.entries(jobs)) {
		const result = jobFindings(repo, workflow, jobId, asObject(value) ?? {});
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

export function gitRepo(root: string): SparseRepo {
	const listed = execFileSync("git", ["ls-files", "-z"], {
		cwd: root,
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
	});
	const files = new Set(listed.split("\0").filter(Boolean));
	return {
		files,
		read: (path) => {
			try {
				return readFileSync(join(root, path), "utf8");
			} catch {
				return undefined;
			}
		},
	};
}

export function scanRepository(root: string): WorkflowScan {
	const repo = gitRepo(root);
	const dir = ".github/workflows";
	const scans = readdirSync(join(root, dir))
		.filter((name) => /\.ya?ml$/u.test(name))
		.sort()
		.map((name) =>
			scanWorkflow(repo, `${dir}/${name}`, repo.read(`${dir}/${name}`) ?? ""),
		);
	return {
		checked: scans.flatMap((scan) => scan.checked),
		skipped: scans.flatMap((scan) => scan.skipped),
		findings: scans.flatMap((scan) => scan.findings),
	};
}

export function formatFinding(finding: SparseFinding): string {
	const where =
		finding.mount === "." ? "" : ` (checkout path ${finding.mount})`;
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
