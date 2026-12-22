import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import process from "node:process";
import { readStdin } from "../lib/read-stdin.mts";
import {
	type AffectedLanes,
	affectedLanes,
	cliRootFileReader,
} from "./affected-lanes.mts";

export type ReadVersions = (
	path: string,
	side: "base" | "head",
) => string | undefined;

export type InertRule =
	| "identical"
	| "json-canonical"
	| "markdown-whitespace"
	| "code-trivia";

export type FileImpact = Readonly<{
	path: string;
	meaningful: boolean;
	rule?: InertRule;
}>;

export type ImpactClassification = Readonly<{
	meaningfulPaths: readonly string[];
	inert: readonly FileImpact[];
	formatCheck: boolean;
	tokenizer: boolean;
	reason?: string;
}>;

export type CodeTokenizer = (path: string, text: string) => string | undefined;

const CODE_PATH = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const MAX_PATHS = 300;

function canonicalJson(text: string): string | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return JSON.stringify(value);
	} catch {
		return undefined;
	}
}

const markdownKey = (text: string): string => text.replace(/\s+/g, " ").trim();

function classifyOne(
	path: string,
	read: ReadVersions,
	tokenize: CodeTokenizer | undefined,
): FileImpact {
	const meaningful: FileImpact = { path, meaningful: true };
	if (path.split("/").some((part) => part === ".." || part === "."))
		return meaningful;
	const base = read(path, "base");
	const head = read(path, "head");
	if (base === undefined || head === undefined) return meaningful;
	if (base === head) return { path, meaningful: false, rule: "identical" };
	if (path.endsWith(".json")) {
		const sortedBase = canonicalJson(base);
		const sortedHead = canonicalJson(head);
		return sortedBase !== undefined && sortedBase === sortedHead
			? { path, meaningful: false, rule: "json-canonical" }
			: meaningful;
	}
	if (path.endsWith(".md"))
		return markdownKey(base) === markdownKey(head)
			? { path, meaningful: false, rule: "markdown-whitespace" }
			: meaningful;
	if (CODE_PATH.test(path) && tokenize) {
		const baseKey = tokenize(path, base);
		const headKey = tokenize(path, head);
		return baseKey !== undefined && baseKey === headKey
			? { path, meaningful: false, rule: "code-trivia" }
			: meaningful;
	}
	return meaningful;
}

export function classifyImpact(
	paths: readonly string[],
	read: ReadVersions,
	tokenize?: CodeTokenizer,
): ImpactClassification {
	const changed = paths
		.map((path) => path.trim())
		.filter((path) => path !== "");
	const formatCheck = changed.some(
		(path) => path.startsWith("scripts/") || path.startsWith("test/"),
	);
	if (changed.length > MAX_PATHS)
		return {
			meaningfulPaths: changed,
			inert: [],
			formatCheck,
			tokenizer: tokenize !== undefined,
			reason: `diff too large to classify (${changed.length} paths)`,
		};
	const selfChange = changed.find((path) => SELF_PATHS.has(path));
	if (selfChange !== undefined)
		return {
			meaningfulPaths: changed,
			inert: [],
			formatCheck,
			tokenizer: tokenize !== undefined,
			reason: `classifier self-change: ${selfChange}`,
		};
	const impacts = changed.map((path) => classifyOne(path, read, tokenize));
	return {
		meaningfulPaths: impacts
			.filter((impact) => impact.meaningful)
			.map((impact) => impact.path),
		inert: impacts.filter((impact) => !impact.meaningful),
		formatCheck,
		tokenizer: tokenize !== undefined,
	};
}

export type ShadowComparison = Readonly<{
	current: AffectedLanes;
	proposed: AffectedLanes;
	dropped: readonly FileImpact[];
	unexplained: readonly string[];
}>;

export function shadowLanes(
	paths: readonly string[],
	classification: ImpactClassification,
	lanes: (paths: readonly string[]) => AffectedLanes = (changed) =>
		affectedLanes(changed),
): ShadowComparison {
	const changed = paths
		.map((path) => path.trim())
		.filter((path) => path !== "");
	const current = lanes(changed);
	const proposed: AffectedLanes =
		changed.length > 0 && classification.meaningfulPaths.length === 0
			? { mode: "skip", reason: "every changed path is inert" }
			: lanes(classification.meaningfulPaths);
	const meaningful = new Set(classification.meaningfulPaths);
	const inertPaths = new Set(classification.inert.map((file) => file.path));
	return {
		current,
		proposed,
		dropped: classification.inert,
		unexplained: changed.filter(
			(path) => !meaningful.has(path) && !inertPaths.has(path),
		),
	};
}

type TypescriptLike = Readonly<{
	ScriptTarget: Readonly<Record<string, number>>;
	LanguageVariant: Readonly<Record<string, number>>;
	ScriptKind: Readonly<Record<string, number>>;
	SyntaxKind: Readonly<Record<string, number>>;
	createScanner: (
		target: number,
		skipTrivia: boolean,
		variant: number,
		text: string,
	) => Readonly<{
		scan: () => number;
		getTokenText: () => string;
		getTextPos: () => number;
	}>;
	createSourceFile: (
		path: string,
		text: string,
		target: number,
		setParentNodes: boolean,
		kind: number,
	) => Readonly<{ parseDiagnostics?: readonly unknown[] }>;
}>;

const DIRECTIVE_COMMENT =
	/@ts-(?:ignore|expect-error|nocheck|check)|biome-ignore|eslint|oxlint|prettier-ignore|istanbul ignore|c8 ignore|v8 ignore|@__PURE__|@__NO_SIDE_EFFECTS__|vite-ignore|webpackIgnore|sourceMappingURL|^\/{2,}\s*<reference/u;

const SELF_PATHS = new Set([
	"scripts/ci/impact-classifier.mts",
	"scripts/lib/read-stdin.mts",
	"scripts/ci/affected-lanes.mts",
	"scripts/ci/dependent-tests.mts",
	"scripts/ci/job-scope.mts",
	".github/workflows/hobo-ci.yml",
]);

export function typescriptTokenizer(ts: TypescriptLike): CodeTokenizer {
	const kind = (name: string): number => ts.SyntaxKind[name] ?? -1;
	const trivia = new Set(
		[
			"WhitespaceTrivia",
			"NewLineTrivia",
			"SingleLineCommentTrivia",
			"MultiLineCommentTrivia",
			"ShebangTrivia",
			"ConflictMarkerTrivia",
		].map(kind),
	);
	const comments = new Set(
		["SingleLineCommentTrivia", "MultiLineCommentTrivia"].map(kind),
	);
	const asiAfter = new Set(
		[
			"ReturnKeyword",
			"ThrowKeyword",
			"BreakKeyword",
			"ContinueKeyword",
			"YieldKeyword",
		].map(kind),
	);
	const newline = kind("NewLineTrivia");
	const shebang = kind("ShebangTrivia");
	const conflict = kind("ConflictMarkerTrivia");
	const endOfFile = kind("EndOfFileToken");
	const plusPlus = kind("PlusPlusToken");
	const minusMinus = kind("MinusMinusToken");
	return (path, text) => {
		try {
			const scriptKind = path.endsWith(".tsx")
				? (ts.ScriptKind.TSX ?? 0)
				: path.endsWith(".jsx")
					? (ts.ScriptKind.JSX ?? 0)
					: /\.[cm]?js$/u.test(path)
						? (ts.ScriptKind.JS ?? 0)
						: (ts.ScriptKind.TS ?? 0);
			const parsed = ts.createSourceFile(
				path,
				text,
				ts.ScriptTarget.Latest ?? 99,
				false,
				scriptKind,
			);
			if ((parsed.parseDiagnostics?.length ?? 0) > 0) return undefined;
			const scanner = ts.createScanner(
				ts.ScriptTarget.Latest ?? 99,
				false,
				path.endsWith("x")
					? (ts.LanguageVariant.JSX ?? 1)
					: (ts.LanguageVariant.Standard ?? 0),
				text,
			);
			const parts: string[] = [];
			let previous = -1;
			let sawNewline = false;
			let lastPos = -1;
			for (let guard = text.length * 2 + 100; guard > 0; guard--) {
				const syntaxKind = scanner.scan();
				if (syntaxKind === endOfFile)
					return createHash("sha256").update(parts.join("\0")).digest("hex");
				if (syntaxKind === conflict) return undefined;
				const pos = scanner.getTextPos();
				if (pos <= lastPos) return undefined;
				lastPos = pos;
				const tokenText = scanner.getTokenText();
				if (syntaxKind === newline) sawNewline = true;
				if (trivia.has(syntaxKind)) {
					if (syntaxKind === shebang) parts.push(`#!${tokenText}`);
					else if (
						comments.has(syntaxKind) &&
						(tokenText.startsWith("/**") || DIRECTIVE_COMMENT.test(tokenText))
					)
						parts.push(`C:${syntaxKind}:${tokenText}`);
					continue;
				}
				const asi =
					sawNewline &&
					(asiAfter.has(previous) ||
						syntaxKind === plusPlus ||
						syntaxKind === minusMinus)
						? "N"
						: "";
				parts.push(`${asi}${syntaxKind}:${tokenText}`);
				previous = syntaxKind;
				sawNewline = false;
			}
			return undefined;
		} catch {
			return undefined;
		}
	};
}

export function loadTokenizer(): CodeTokenizer | undefined {
	try {
		const ts = createRequire(import.meta.url)(
			"typescript-legacy",
		) as TypescriptLike;
		return typescriptTokenizer(ts);
	} catch {
		return undefined;
	}
}

function cliVersionReader(baseRef: string): ReadVersions {
	let mergeBase = baseRef;
	try {
		mergeBase = execFileSync(
			"git",
			["merge-base", "--end-of-options", baseRef, "HEAD"],
			{
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			},
		).trim();
	} catch {}
	if (mergeBase === "") mergeBase = baseRef;
	return (path, side) => {
		try {
			return side === "head"
				? readFileSync(path, "utf8")
				: execFileSync(
						"git",
						["show", "--end-of-options", `${mergeBase}:${path}`],
						{
							encoding: "utf8",
							stdio: ["ignore", "pipe", "ignore"],
						},
					);
		} catch {
			return undefined;
		}
	};
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const mode = process.env.HOBO_IMPACT_GATE ?? "shadow";
	const input = readStdin();
	const paths = input.split("\n");
	if (mode === "off") {
		console.error("impact-gate: off");
		process.exit(0);
	}
	const baseArgument = process.argv.find((argument) =>
		argument.startsWith("--base="),
	);
	const meaningfulOut = process.argv
		.find((argument) => argument.startsWith("--meaningful-out="))
		?.slice("--meaningful-out=".length);
	const classification: ImpactClassification =
		baseArgument === undefined
			? {
					meaningfulPaths: paths
						.map((path) => path.trim())
						.filter((path) => path !== ""),
					inert: [],
					formatCheck: paths.some(
						(path) => path.startsWith("scripts/") || path.startsWith("test/"),
					),
					tokenizer: false,
					reason: "no --base given",
				}
			: classifyImpact(
					paths,
					cliVersionReader(baseArgument.slice("--base=".length)),
					loadTokenizer(),
				);
	const shadow =
		baseArgument === undefined
			? shadowLanes(paths, classification)
			: shadowLanes(paths, classification, (changed) =>
					affectedLanes(
						changed,
						undefined,
						undefined,
						cliRootFileReader(baseArgument.slice("--base=".length)),
					),
				);
	if (meaningfulOut)
		writeFileSync(
			meaningfulOut,
			classification.meaningfulPaths.length === 0
				? ""
				: `${classification.meaningfulPaths.join("\n")}\n`,
		);
	console.error(
		[
			`impact-gate(${mode}): ${classification.meaningfulPaths.length} meaningful, ${classification.inert.length} inert, formatCheck=${classification.formatCheck}, tokenizer=${classification.tokenizer}`,
			...classification.inert.map(
				(file) => `  inert ${file.path} (${file.rule})`,
			),
			`  lanes: current=${shadow.current.mode} proposed=${shadow.proposed.mode} unexplained=${shadow.unexplained.length}`,
			...(mode === "enforce"
				? ["  enforce is not wired in this slice: execution unchanged"]
				: ["  shadow only: execution unchanged"]),
		].join("\n"),
	);
	process.stdout.write(
		`${JSON.stringify({ mode, ...classification, shadow }, null, 2)}\n`,
	);
}
