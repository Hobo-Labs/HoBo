import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const IMPLEMENTATION_EXTENSIONS = new Set([
	".cjs",
	".cts",
	".cue",
	".js",
	".json",
	".mjs",
	".mts",
	".proto",
	".ts",
	".wit",
]);

const DOC_ONLY_EXTENSIONS = new Set([".md", ".mdx", ".txt"]);
const DRAFT_PROOF_KINDS = new Set([
	"technical-proofs",
	"exp-proofs",
	"epic-proofs",
	"projects",
]);

const SOURCE_EXTENSIONS = new Set([
	".cjs",
	".cts",
	".cue",
	".js",
	".jsx",
	".mjs",
	".mts",
	".proto",
	".ts",
	".tsx",
	".wit",
]);

const COMMENT_OR_LITERAL =
	/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
const TEST_SOURCE_PATH =
	/(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[^/]+$/u;
const RAW_INPUT = /\bunknown\b|\bJSON\s*\.\s*parse\b|\.json\s*\(/u;
const PARSER_WORD =
	/ (parse|parsed|parser|parsers|parses|parsing|decode|decoded|decoder|decoders|decodes|decoding|brand|branded) /u;
const EVENT_STORE_WORDS = / event stores? /u;
const EVENT_WORDS = / (events?|commands?) /u;
const READ_SIDE_WORDS =
	/ (projections?|projector|materialized views?|read (stores?|models?)|snapshots?|folds?|reducers?) /u;

const PRODUCTION_PACKAGE_PARENTS = new Set(["packages"]);
const NESTED_PRODUCTION_CATEGORIES = new Set([
	"adapters",
	"runtimes",
	"providers",
	"iac",
	"connectors",
	"packs",
]);

export function isProductionPackageRoot(packageRoot) {
	return PRODUCTION_PACKAGE_PARENTS.has(
		normalizePath(packageRoot).split("/")[0],
	);
}

const PRODUCTION_CHECKS = [
	{
		code: "missing-data-models-folder",
		message:
			"Define protobuf records and CUE constraints inside the package-local data-models/ folder (at least one .proto and one .cue).",
		passes: (evidence) =>
			evidence.hasDataModelsProto && evidence.hasDataModelsCue,
	},
	{
		code: "misplaced-data-model",
		message:
			"Move all .proto/.cue files under the package-local data-models/ folder; production packages allow no other location.",
		passes: (evidence) => !evidence.hasMisplacedDataModel,
	},
	{
		code: "missing-contracts-pact",
		message:
			"Keep executable PACT consumer/provider evidence (*.pact.json with consumer, provider, interactions) under the package-local contracts/ folder.",
		passes: (evidence) => evidence.hasContractsPact,
	},
];

const REQUIRED_CHECKS = [
	{
		code: "missing-pact-contract",
		message:
			"Add an executable PACT contract for each changed service boundary.",
		passes: (evidence) => evidence.hasPactContract,
	},
	{
		code: "missing-protobuf-definition",
		message:
			"Define changed records, messages, data shapes, and objects in protobuf.",
		passes: (evidence) => evidence.hasProtobufDefinition,
	},
	{
		code: "missing-cue-constraints",
		message:
			"Add CUE constraints for every protobuf type in the changed package.",
		passes: (evidence) => evidence.hasCueConstraints,
	},
	{
		code: "missing-parse-derived-type",
		message:
			"Source that accepts raw input (unknown, JSON.parse, .json()) must parse it into derived types through named parse/decode functions or branded types.",
		passes: (evidence) => evidence.hasParseDerivedTypes,
	},
	{
		code: "missing-event-architecture",
		message:
			"Source that names an event store must also name its commands/events and the projection, materialized view, read model, snapshot, or fold that reads them.",
		passes: (evidence) => evidence.hasEventArchitecture,
	},
	{
		code: "parallel-proto-type",
		message: (evidence) =>
			`Import generated types from src/_generated/**_pb.ts instead of hand-declaring proto-shaped types (AGENTS.md); annotate deliberate exceptions with // parallel-type-allowed:. Offenders: ${evidence.parallelTypeDeclarations.join(", ")}`,
		passes: (evidence) => evidence.parallelTypeDeclarations.length === 0,
	},
];

export function foreignLockfileProblems(files) {
	const problems = [];
	for (const file of unique(files.map(normalizePath))) {
		if (
			/(^|\/)(package-lock\.json|yarn\.lock)$/u.test(file) ||
			(file.endsWith("/pnpm-lock.yaml") && file !== "pnpm-lock.yaml")
		) {
			problems.push({
				code: "single-lockfile",
				message:
					"pnpm workspace allows only the root pnpm-lock.yaml; remove nested or npm/yarn lockfiles",
				packageRoot: file,
			});
		}
	}
	return problems;
}

export async function checkArchitectureGuardrails({
	root = process.cwd(),
	files,
} = {}) {
	const normalizedFiles = unique((files ?? []).map(normalizePath));
	const frozen = frozenPromotedProofRoots(root);
	const packageRoots = implementationPackageRoots(normalizedFiles).filter(
		(packageRoot) => !frozen.has(packageRoot),
	);
	const problems = foreignLockfileProblems(normalizedFiles);

	const evidenceByPackage = await Promise.all(
		packageRoots.map(async (packageRoot) => ({
			packageRoot,
			evidence: await collectEvidence(root, packageRoot),
		})),
	);

	const checksFor = (packageRoot) =>
		isProductionPackageRoot(packageRoot)
			? [...REQUIRED_CHECKS, ...PRODUCTION_CHECKS]
			: REQUIRED_CHECKS;

	const baseline = guardrailBaseline(root);
	const isBaselined = (code, packageRoot) =>
		(baseline[code] ?? []).includes(packageRoot);

	for (const { packageRoot, evidence } of evidenceByPackage) {
		for (const check of checksFor(packageRoot)) {
			const passes = check.passes(evidence);
			if (passes && isBaselined(check.code, packageRoot)) {
				problems.push({
					code: "stale-guardrail-baseline",
					message: `${check.code} now passes; remove ${packageRoot} from ${GUARDRAIL_BASELINE_PATH}.`,
					packageRoot,
				});
			}
			if (!passes && !isBaselined(check.code, packageRoot)) {
				problems.push({
					code: check.code,
					message:
						Object.prototype.toString.call(check.message) ===
						"[object Function]"
							? check.message(evidence)
							: check.message,
					packageRoot,
				});
			}
		}
	}

	return { packageRoots, problems };
}

const GUARDRAIL_BASELINE_PATH = "scripts/architecture-guardrails-baseline.json";

function guardrailBaseline(root) {
	try {
		return JSON.parse(
			readFileSync(
				path.join(root, ...GUARDRAIL_BASELINE_PATH.split("/")),
				"utf8",
			),
		);
	} catch {
		return {};
	}
}

function frozenPromotedProofRoots(root) {
	try {
		const ledger = JSON.parse(
			readFileSync(path.join(root, "scripts", "promotions.json"), "utf8"),
		);
		return new Set(
			(ledger.promotions ?? [])
				.filter((entry) => entry.status === "frozen")
				.map((entry) => normalizePath(entry.proof))
				.map((proofPath) => {
					const parts = proofPath.split("/");
					return parts.slice(0, 4).join("/");
				}),
		);
	} catch {
		return new Set();
	}
}

export function implementationPackageRoots(files) {
	const roots = [];

	for (const file of files) {
		const normalized = normalizePath(file);
		if (!isImplementationFile(normalized)) continue;
		const root = implementationPackageRoot(normalized);
		if (!root) continue;
		roots.push(root);
	}

	return unique(roots);
}

async function collectEvidence(root, packageRoot) {
	const absolutePackageRoot = path.join(root, ...packageRoot.split("/"));
	const files = existsSync(absolutePackageRoot)
		? await listFiles(absolutePackageRoot, absolutePackageRoot)
		: [];
	const sourceCode = [];
	const typeScriptSources = [];
	const protoTypes = new Set();
	const cueTexts = [];
	let hasPactContract = false;
	let hasProtobufDefinition = false;
	let hasDataModelsProto = false;
	let hasDataModelsCue = false;
	let hasMisplacedDataModel = false;
	let hasContractsPact = false;

	for (const file of files) {
		const normalized = normalizePath(file);
		const ext = path.extname(file).toLowerCase();

		if (
			/\.pact\.json$/i.test(normalized) ||
			/(^|\/)pacts?\//i.test(normalized)
		) {
			hasPactContract =
				hasPactContract ||
				(await isPactContract(path.join(absolutePackageRoot, file)));
		}
		if (ext === ".proto") {
			hasProtobufDefinition = true;
			for (const typeName of protoTypeNames(
				await readFile(path.join(absolutePackageRoot, file), "utf8"),
			)) {
				protoTypes.add(typeName);
			}
		}
		if (ext === ".cue") {
			cueTexts.push(
				await readFile(path.join(absolutePackageRoot, file), "utf8"),
			);
		}
		if (ext === ".proto" || ext === ".cue") {
			if (normalized.startsWith("data-models/")) {
				if (ext === ".proto") hasDataModelsProto = true;
				if (ext === ".cue") hasDataModelsCue = true;
			} else {
				hasMisplacedDataModel = true;
			}
		}
		if (
			normalized.startsWith("contracts/") &&
			normalized.toLowerCase().endsWith(".pact.json")
		) {
			hasContractsPact =
				hasContractsPact ||
				(await isPactContract(path.join(absolutePackageRoot, file)));
		}

		if (
			SOURCE_EXTENSIONS.has(ext) &&
			!/(^|\/)_generated(\/|$)/.test(normalized)
		) {
			const contents = await readFile(
				path.join(absolutePackageRoot, file),
				"utf8",
			);
			if (!TEST_SOURCE_PATH.test(normalized)) {
				sourceCode.push(contents.replace(COMMENT_OR_LITERAL, " "));
			}
			if (ext === ".ts" && normalized.startsWith("src/")) {
				typeScriptSources.push({ file: normalized, contents });
			}
		}
	}

	const combinedSourceCode = sourceCode.join("\n");
	const sourceWords = identifierWords(combinedSourceCode);
	const combinedCueText = cueTexts.join("\n");

	return {
		hasPactContract,
		hasProtobufDefinition,
		hasCueConstraints:
			protoTypes.size > 0 &&
			[...protoTypes].every((typeName) =>
				cueDefinesType(combinedCueText, typeName),
			),
		hasParseDerivedTypes:
			!RAW_INPUT.test(combinedSourceCode) ||
			PARSER_WORD.test(sourceWords.replaceAll(" json parse ", " json ")),
		hasEventArchitecture:
			!EVENT_STORE_WORDS.test(sourceWords) ||
			(EVENT_WORDS.test(sourceWords) && READ_SIDE_WORDS.test(sourceWords)),
		hasDataModelsProto,
		hasDataModelsCue,
		hasMisplacedDataModel,
		hasContractsPact,
		parallelTypeDeclarations: parallelTypeDeclarations(
			typeScriptSources,
			protoTypes,
		),
	};
}

function identifierWords(code) {
	const words = (code.match(/[A-Za-z][A-Za-z0-9]*/gu) ?? []).map((identifier) =>
		identifier
			.replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
			.replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2"),
	);
	return ` ${words.join(" ").toLowerCase().replace(/\s+/gu, " ")} `;
}

const PARALLEL_TYPE_MARKERS = ["domain-view:", "parallel-type-allowed:"];

function hasMarkerAbove(lines, index, marker) {
	if ((lines[index] ?? "").includes(marker)) return true;
	for (let above = index - 1; above >= 0; above -= 1) {
		const text = (lines[above] ?? "").trim();
		const isComment =
			text.startsWith("//") ||
			text.startsWith("*") ||
			text.startsWith("/*") ||
			text.endsWith("*/");
		if (!isComment) return false;
		if (text.includes(marker)) return true;
	}
	return false;
}
function parallelTypeDeclarations(typeScriptSources, protoTypes) {
	if (protoTypes.size === 0) return [];
	const offenders = [];
	for (const { file, contents } of typeScriptSources) {
		const lines = contents.split(/\r?\n/u);
		for (const [index, line] of lines.entries()) {
			const match = line.match(
				/^\s*(?:export\s+)?(?:interface\s+([A-Za-z_$][\w$]*)[\s<{]|type\s+([A-Za-z_$][\w$]*)(?:<[^>]*>)?\s*=\s*\{)/u,
			);
			const name = match?.[1] ?? match?.[2];
			if (!name || !protoTypes.has(name)) continue;
			if (
				PARALLEL_TYPE_MARKERS.some((marker) =>
					hasMarkerAbove(lines, index, marker),
				)
			) {
				continue;
			}
			offenders.push(`${file}:${index + 1} ${name}`);
		}
	}
	return offenders;
}

function protoTypeNames(content) {
	const withoutComments = content
		.replace(/\/\*[\s\S]*?\*\//g, " ")
		.replace(/\/\/[^\n]*/g, " ");
	return [
		...withoutComments.matchAll(
			/\b(?:message|enum)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g,
		),
	].map((match) => match[1]);
}

function cueDefinesType(content, typeName) {
	const escaped = escapeRegExp(typeName);
	return new RegExp(`(^|\\n)\\s*#?${escaped}\\s*:`, "m").test(content);
}

function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function isPactContract(file) {
	if (!/\.pact\.json$/i.test(file)) return false;

	try {
		const pact = JSON.parse(await readFile(file, "utf8"));
		return Boolean(
			pact.consumer && pact.provider && Array.isArray(pact.interactions),
		);
	} catch {
		return false;
	}
}

async function listFiles(base, current) {
	const entries = await readdir(current, { withFileTypes: true });
	const files = [];

	for (const entry of entries) {
		if (entry.name === "node_modules" || entry.name === ".git") continue;

		const absolute = path.join(current, entry.name);
		if (entry.isDirectory()) {
			files.push(...(await listFiles(base, absolute)));
		} else if (entry.isFile()) {
			files.push(path.relative(base, absolute));
		}
	}

	return files;
}

function changedFiles(args) {
	const baseArg = [...args].find((arg) => arg.startsWith("--base="));
	const base =
		baseArg?.slice("--base=".length) ?? process.env.HOBO_ARCHITECTURE_BASE;

	if (args.has("--all")) {
		return split(git(["ls-files", "packages", "examples", "src/draft"]));
	}

	if (args.has("--staged")) {
		return split(
			git(["diff", "--cached", "--name-only", "--diff-filter=ACMR"]),
		);
	}

	if (base) {
		return split(
			git(["diff", "--name-only", "--diff-filter=ACMR", `${base}...HEAD`]),
		);
	}

	return unique([
		...split(git(["diff", "--name-only", "--diff-filter=ACMR", "HEAD"])),
		...split(git(["ls-files", "--others", "--exclude-standard"])),
	]);
}

function git(args) {
	return execFileSync("git", args, {
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
	}).trim();
}

function implementationPackageRoot(file) {
	const parts = normalizePath(file).split("/");
	if (PRODUCTION_PACKAGE_PARENTS.has(parts[0]) && parts.length >= 3) {
		if (parts[1] && NESTED_PRODUCTION_CATEGORIES.has(parts[1]) && parts[2]) {
			return parts.slice(0, 3).join("/");
		}
		return parts.slice(0, 2).join("/");
	}

	if (parts[0] !== "src" || parts[1] !== "draft" || !parts[2]) return undefined;

	const isPackageDir = (segment, next) =>
		segment && !segment.startsWith("_") && next !== undefined;

	if (parts[2] === "exp-proofs" && parts[3] && !parts[3].startsWith("_")) {
		return isPackageDir(parts[4], parts[5])
			? parts.slice(0, 5).join("/")
			: undefined;
	}

	if (DRAFT_PROOF_KINDS.has(parts[2])) {
		return isPackageDir(parts[3], parts[4])
			? parts.slice(0, 4).join("/")
			: undefined;
	}

	return undefined;
}

function split(output) {
	return output ? output.split(/\r?\n/).map(normalizePath) : [];
}

function isImplementationFile(file) {
	const ext = path.extname(file).toLowerCase();
	if (DOC_ONLY_EXTENSIONS.has(ext)) return false;

	const basename = path.basename(file);
	if (
		basename === "package.json" ||
		basename === "pnpm-lock.yaml" ||
		basename === "pnpm-workspace.yaml"
	)
		return true;

	return IMPLEMENTATION_EXTENSIONS.has(ext);
}

function normalizePath(file) {
	return file.split(path.sep).join("/");
}

function unique(values) {
	return [...new Set(values)];
}

function formatProblems(problems) {
	const lines = [
		"HoBo architecture guardrails failed for changed implementation packages.",
		"Each changed package must provide PACT, protobuf, CUE, parse-don't-validate, and event architecture evidence before CI.",
	];

	for (const problem of problems) {
		lines.push(
			`- ${problem.packageRoot}: ${problem.code} - ${problem.message}`,
		);
	}

	return lines.join("\n");
}

function trackedForeignLockfiles() {
	return split(git(["ls-files"])).filter((file) => {
		const normalized = normalizePath(file);
		return (
			/(^|\/)(package-lock\.json|yarn\.lock)$/u.test(normalized) ||
			(normalized.endsWith("/pnpm-lock.yaml") &&
				normalized !== "pnpm-lock.yaml")
		);
	});
}

async function main() {
	const args = new Set(process.argv.slice(2));
	const files = unique([...changedFiles(args), ...trackedForeignLockfiles()]);
	const result = await checkArchitectureGuardrails({ files });

	if (result.problems.length > 0) {
		console.error(formatProblems(result.problems));
		process.exit(1);
	}

	console.log(
		result.packageRoots.length > 0
			? `Architecture guardrails OK: ${result.packageRoots.length} changed implementation package(s).`
			: "Architecture guardrails OK: no changed implementation packages.",
	);
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
	await main();
}
