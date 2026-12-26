import { readFileSync } from "node:fs";
import { matchesGlob, posix } from "node:path";
import ts from "typescript";
import { gitLsFiles } from "../lib/unit-test-selection.ts";
import { readWorkspaceInventory } from "../lib/workspace-packages.mts";
import {
	commandOptions,
	type Manifest,
	shellCommands,
} from "./empty-test-commands.mts";
import type { LedgerFindings } from "./ledger-findings.mts";

export type Tree = Readonly<{
	files: readonly string[];
	read: (file: string) => string;
}>;

export type Declaration = Readonly<
	| { needs: "account" | "cluster" | "tool"; reason: string }
	| { alternativeTo: string; reason: string }
	| { providedBy: string; mentioning?: string; reason: string }
>;

type Declarations = Readonly<Record<string, Declaration>>;
type Gates = ReadonlyMap<string, ReadonlySet<string>>;
type Module = Readonly<{
	source: ts.SourceFile;
	values: ReadonlyMap<string, ts.Node>;
	imports: ReadonlyMap<string, readonly [file: string, name: string]>;
}>;
type TestRun = Readonly<{
	dir: string;
	patterns: readonly string[];
	exclude: readonly string[];
	sets: ReadonlySet<string>;
}>;

const TEST_FILE = /\.(?:test|spec)\.[cm]?tsx?$/u;
const MAY_SKIP = /\.skip\b|\bskip:|\bskipIf\b|\brunIf\b/u;
const VARIABLE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/u;
const VARIABLE_TAIL = /^(?:_[A-Z0-9]+)+$/u;
const ENVIRONMENT = /(?:^|\.)env$/iu;
const SKIP_MEMBER = /\.skip$/u;
const TEST_FUNCTION = /^(?:describe|it|suite|test)\b/u;
const SET_BY_RUNNER = new Set(["CI", "GITHUB_ACTIONS", "PATH"]);
const ASSIGNED = /^([A-Z][A-Z0-9_]*)=/u;
const EXPORTED = /^\s*export\s+([A-Z][A-Z0-9_]*)=/gmu;
const WORKFLOW_ENV = /^\s+([A-Z][A-Z0-9_]*):\s*\S/gmu;
const SCRIPT_ENV = /\b([A-Z][A-Z0-9_]*):/gu;
const COMMENT_LINE = /^\s*#.*$/gmu;
const NAMED_TEST = /["']([^"'\s]+\.test\.[cm]?tsx?)["']/gu;

const PREPARED_CLUSTER =
	"reads the address and token of a multicluster hub that a person prepares with the package README";
const OTHER_CONNECTION =
	"another way to reach the PostgreSQL server that CI passes as a URL";

export const GATE_DECLARATIONS = {
	"CONVEX_LIVE_*": {
		needs: "account",
		reason: "deploys to a project in the owner's Convex team",
	},
	"FLUX_LIVE_*": {
		needs: "account",
		reason: "deploys an application to the owner's Flux account",
	},
	HOBO_AI_BDD_CMD: {
		needs: "tool",
		reason: "names an ai-bdd command, which HoBo neither installs nor pins",
	},
	HOBO_ALCHEMY_KMS_EMULATOR: {
		providedBy:
			"packages/internal/providers/cloud/aws-yard/test/aws-emulator-container.mts",
		mentioning: "HOBO_ALCHEMY_KMS_EMULATOR",
		reason: "the emulator runner sets it once its second emulator answers",
	},
	HOBO_ALCHEMY_MOTO_ENDPOINT: {
		providedBy:
			"packages/internal/providers/cloud/aws-yard/test/aws-emulator-container.mts",
		mentioning: "HOBO_ALCHEMY_MOTO_ENDPOINT",
		reason: "the emulator runner sets it once its second emulator answers",
	},
	HOBO_CD_LIVE_YARD_TRIAL: {
		needs: "account",
		reason: "deploys through the owner's registered Yards",
	},
	"HOBO_CI_AGENT_LIVE_*": {
		needs: "account",
		reason: "calls a paid model and writes to the owner's repository",
	},
	HOBO_CI_TEST_POSTGRES: {
		alternativeTo: "HOBO_FLEET_ENROLLMENT_CI",
		reason: OTHER_CONNECTION,
	},
	"HOBO_CLOUDFLARE_LIVE_*": {
		needs: "account",
		reason: "creates load balancers in the owner's Cloudflare zone",
	},
	HOBO_FLEET_NATS_SERVER_BIN: {
		providedBy: "mise.toml",
		mentioning: "nats-server",
		reason:
			"CI finds nats-server on PATH, and these suites fail there without it",
	},
	HOBO_FLUX_LIVE: {
		needs: "account",
		reason: "deploys an application to the owner's Flux account",
	},
	"HOBO_GITHUB_PAGES_LIVE_*": {
		needs: "account",
		reason: "publishes to the owner's GitHub Pages site",
	},
	"HOBO_HELLO_LIVE_*": {
		needs: "account",
		reason: "deploys to the owner's Cloudflare and Vercel accounts",
	},
	"HOBO_KIND_KARMADA_*": { needs: "cluster", reason: PREPARED_CLUSTER },
	"HOBO_KIND_OCM_*": { needs: "cluster", reason: PREPARED_CLUSTER },
	"HOBO_NPM_LIVE_*": {
		needs: "account",
		reason: "publishes a package under the owner's npm scope",
	},
	"HOBO_OCI_LIVE_*": {
		needs: "account",
		reason: "signs in to the owner's registry",
	},
	"HOBO_POSTGRES_LIVE_*": {
		needs: "account",
		reason:
			"signs in to two hosted servers with passwords from the owner's store",
	},
	HOBO_REQUIRE_BROWSER: {
		alternativeTo: "PLAYWRIGHT_CHROMIUM_PATH",
		reason: "makes a local run fail without a browser, as CI always does",
	},
	HOBO_RUN_LIVE_CROSSPLANE: {
		needs: "cluster",
		reason:
			"needs a Crossplane cluster whose compositions make every claim ready",
	},
	HOBO_TEST_FENCE_PG_SOCKET: {
		alternativeTo: "HOBO_TEST_POSTGRES_URL",
		reason: OTHER_CONNECTION,
	},
	HOBO_TEST_JOURNAL_PG_SOCKET: {
		alternativeTo: "HOBO_TEST_POSTGRES_URL",
		reason: OTHER_CONNECTION,
	},
	HOBO_TEST_JOURNAL_PG_URL: {
		alternativeTo: "HOBO_TEST_POSTGRES_URL",
		reason: OTHER_CONNECTION,
	},
	HOBO_TEST_NEON_PG_URL_FILE: {
		needs: "account",
		reason: "reads the connection of a database in the owner's Neon project",
	},
	"HOBO_TRAINING_LIVE_*": {
		needs: "tool",
		reason:
			"needs a server running an open-weights model, which HoBo neither installs nor pins",
	},
	PLAYWRIGHT_BROWSERS_PATH: {
		alternativeTo: "PLAYWRIGHT_CHROMIUM_PATH",
		reason: "another way to find the browser CI passes by path",
	},
	PLAYWRIGHT_CHROMIUM_PATH: {
		providedBy: "scripts/ci/dependent-tests.mts",
		reason: "the workspace tests install a browser for the suites listed there",
	},
	"RAILWAY_LIVE_*": {
		needs: "account",
		reason: "deploys to a project in the owner's Railway account",
	},
	TESTCONTAINERS: {
		alternativeTo: "HOBO_FLEET_ENROLLMENT_CI",
		reason: "starts the same PostgreSQL container in a local run",
	},
} satisfies Declarations;

function moduleOf(file: string, tree: Tree, tracked: ReadonlySet<string>) {
	const source = ts.createSourceFile(
		file,
		tree.read(file),
		ts.ScriptTarget.Latest,
		true,
	);
	const values = new Map<string, ts.Node>();
	const imports = new Map<string, readonly [string, string]>();
	const keep = (name: string, value: ts.Node): void => {
		if (!values.has(name)) values.set(name, value);
	};
	const bind = (name: ts.BindingName, value: ts.Node): void => {
		if (ts.isIdentifier(name)) {
			keep(name.text, value);
			return;
		}
		for (const element of name.elements)
			if (ts.isBindingElement(element) && element.name)
				bind(element.name, ENVIRONMENT.test(value.getText()) ? element : value);
	};
	const visit = (node: ts.Node): void => {
		if (ts.isVariableDeclaration(node) && node.initializer)
			bind(node.name, node.initializer);
		if (ts.isFunctionDeclaration(node) && node.name && node.body)
			keep(node.name.text, node.body);
		if (ts.isImportDeclaration(node)) {
			const bindings = node.importClause?.namedBindings;
			const target = ts.isStringLiteral(node.moduleSpecifier)
				? resolveImport(file, node.moduleSpecifier.text, tracked)
				: undefined;
			if (target && bindings && ts.isNamedImports(bindings))
				for (const { name, propertyName } of bindings.elements)
					imports.set(name.text, [target, (propertyName ?? name).text]);
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return { source, values, imports };
}

function readsEnvironment({ parent }: ts.BindingElement): boolean {
	const owner = parent.parent;
	return (
		ts.isVariableDeclaration(owner) &&
		owner.initializer !== undefined &&
		ENVIRONMENT.test(owner.initializer.getText())
	);
}

function resolveImport(
	from: string,
	specifier: string,
	tracked: ReadonlySet<string>,
): string | undefined {
	if (!specifier.startsWith(".")) return undefined;
	const path = posix.join(posix.dirname(from), specifier);
	return [
		path,
		path.replace(/\.([cm]?)js$/u, ".$1ts"),
		`${path}.ts`,
		`${path}.mts`,
		`${path}/index.ts`,
	].find((candidate) => tracked.has(candidate));
}

function gateConditions(source: ts.SourceFile): ts.Node[] {
	const conditions: ts.Node[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isCallExpression(node)) {
			const called = node.expression;
			if (
				ts.isPropertyAccessExpression(called) &&
				/^(?:skipIf|runIf)$/u.test(called.name.text)
			)
				conditions.push(...node.arguments);
			if (SKIP_MEMBER.test(called.getText())) {
				let outer = node.parent;
				while (!ts.isIfStatement(outer) && !ts.isSourceFile(outer))
					outer = outer.parent;
				if (ts.isIfStatement(outer)) conditions.push(outer.expression);
			}
			if (TEST_FUNCTION.test(called.getText()))
				for (const argument of node.arguments)
					if (ts.isObjectLiteralExpression(argument))
						for (const property of argument.properties)
							if (
								ts.isPropertyAssignment(property) &&
								property.name.getText() === "skip"
							)
								conditions.push(property.initializer);
		}
		if (
			ts.isConditionalExpression(node) &&
			[node.whenTrue, node.whenFalse].some((branch) =>
				SKIP_MEMBER.test(branch.getText()),
			)
		)
			conditions.push(node.condition);
		ts.forEachChild(node, visit);
	};
	visit(source);
	return conditions;
}

export function gatedTests(tree: Tree): Gates {
	const tracked = new Set(tree.files);
	const modules = new Map<string, Module>();
	const load = (file: string): Module => {
		const known = modules.get(file) ?? moduleOf(file, tree, tracked);
		modules.set(file, known);
		return known;
	};
	const variables = (file: string, start: ts.Node): Set<string> => {
		const found = new Set<string>();
		const prefixes = new Set<string>();
		const tails = new Set<string>();
		const seen = new Set<string>();
		const visit = (from: string, node: ts.Node): void => {
			if (
				ts.isPropertyAccessExpression(node) &&
				ENVIRONMENT.test(node.expression.getText())
			)
				found.add(node.name.text);
			if (ts.isBindingElement(node) && readsEnvironment(node))
				found.add((node.propertyName ?? node.name)?.getText() ?? "");
			if (
				ts.isElementAccessExpression(node) &&
				ENVIRONMENT.test(node.expression.getText())
			) {
				const name = node.argumentExpression;
				if (ts.isStringLiteralLike(name)) found.add(name.text);
				if (ts.isTemplateExpression(name))
					tails.add(name.templateSpans.at(-1)?.literal.text ?? "");
			}
			if (ts.isStringLiteralLike(node) && VARIABLE.test(node.text))
				prefixes.add(node.text);
			if (
				ts.isIdentifier(node) &&
				!(
					ts.isPropertyAccessExpression(node.parent) &&
					node.parent.name === node
				) &&
				!seen.has(`${from}#${node.text}`)
			) {
				seen.add(`${from}#${node.text}`);
				const { values, imports } = load(from);
				const value = values.get(node.text);
				const imported = imports.get(node.text);
				if (value) visit(from, value);
				else if (imported) {
					const [target, name] = imported;
					const exported = load(target).values.get(name);
					seen.add(`${target}#${name}`);
					if (exported) visit(target, exported);
				}
			}
			ts.forEachChild(node, (child) => visit(from, child));
		};
		visit(file, start);
		for (const tail of tails)
			if (VARIABLE_TAIL.test(tail))
				for (const prefix of prefixes) found.add(`${prefix}${tail}`);
		return found;
	};
	const gates = new Map<string, ReadonlySet<string>>();
	for (const file of tree.files) {
		if (!TEST_FILE.test(file) || !MAY_SKIP.test(tree.read(file))) continue;
		const names = new Set(
			gateConditions(load(file).source)
				.flatMap((condition) => [...variables(file, condition)])
				.filter((name) => VARIABLE.test(name) && !SET_BY_RUNNER.has(name)),
		);
		if (names.size > 0) gates.set(file, names);
	}
	return gates;
}

function matches(pattern: RegExp, text: string): string[] {
	return [...text.matchAll(pattern)].flatMap(([, name]) => name ?? []);
}

export function ciTestRuns(
	callers: readonly string[],
	manifests: readonly Manifest[],
	tree: Tree,
): TestRun[] {
	const tracked = new Set(tree.files);
	const runs: TestRun[] = [];
	const visit = (
		words: readonly string[],
		dir: string,
		inherited: ReadonlySet<string>,
		active: readonly string[],
	): void => {
		const own = words.flatMap((word) => ASSIGNED.exec(word)?.[1] ?? []);
		const sets = new Set([...inherited, ...own]);
		const separator = words.indexOf("--", words.indexOf("run"));
		const forwarded = separator < 0 ? [] : words.slice(separator + 1);
		const named = commandOptions(words).values.get("--filter") ?? [];
		const wanted = named.map((name) => name.replace(/^\.\//u, ""));
		const targets = manifests.filter((manifest) =>
			wanted.length > 0
				? wanted.includes(manifest.name) || wanted.includes(manifest.dir)
				: manifest.dir === dir,
		);
		const vitest = words.findIndex((word) => /(?:^|\/)vitest$/u.test(word));
		if (vitest >= 0) {
			const { positional, values } = commandOptions(words.slice(vitest + 1));
			for (const target of targets)
				runs.push({
					dir: target.dir,
					patterns: positional.filter(
						(word) => !/^(?:run|\d+|\d*>.*)$/u.test(word),
					),
					exclude: values.get("--exclude") ?? [],
					sets,
				});
			return;
		}
		if (words.includes("--category=scripts")) {
			runs.push({ dir, patterns: ["scripts/test/"], exclude: [], sets });
			return;
		}
		const nodeTest = words.indexOf("--test");
		if (nodeTest >= 0) {
			const { positional } = commandOptions(words.slice(nodeTest + 1));
			if (positional.length > 0)
				runs.push({ dir, patterns: positional, exclude: [], sets });
			return;
		}
		if (words.includes("node"))
			for (const word of words) {
				const file = posix.join(dir, word);
				if (!/\/test\/.*\.mts$/u.test(file) || !tracked.has(file)) continue;
				const text = tree.read(file);
				runs.push({
					dir,
					patterns: matches(NAMED_TEST, text),
					exclude: [],
					sets: new Set([...sets, ...matches(SCRIPT_ENV, text)]),
				});
			}
		if (!words.some((word) => word === "pnpm" || word === "turbo")) return;
		for (const { dir: home, scripts } of targets) {
			const at = words.findIndex(
				(word, index) =>
					scripts[word] !== undefined &&
					!/^--[^=]+$/u.test(words[index - 1] ?? ""),
			);
			const name = words[at] ?? "";
			const script = scripts[name];
			const key = `${home}#${name}`;
			if (script === undefined || active.includes(key)) continue;
			const extra = words.includes("turbo") ? forwarded : words.slice(at + 1);
			const commands = shellCommands(script, home);
			for (const [index, command] of commands.entries())
				visit(
					index === commands.length - 1
						? [...command.words, ...extra]
						: command.words,
					command.dir,
					sets,
					[...active, key],
				);
		}
	};
	for (const caller of callers) {
		const text = caller.replace(COMMENT_LINE, "").replace(/\\\n\s*/gu, " ");
		const sets = new Set([
			...matches(EXPORTED, text),
			...matches(WORKFLOW_ENV, text),
		]);
		for (const line of text.split("\n"))
			for (const { words } of shellCommands(line, "."))
				visit(words, ".", sets, []);
	}
	return runs;
}

export function runsFile(
	{ dir, patterns, exclude }: TestRun,
	file: string,
): boolean {
	const path = dir === "." ? file : file.slice(dir.length + 1);
	return (
		(dir === "." || file.startsWith(`${dir}/`)) &&
		!exclude.some((glob) => matchesGlob(path, glob)) &&
		(patterns.length === 0
			? dir !== "."
			: patterns.some(
					(pattern) => path.includes(pattern) || matchesGlob(path, pattern),
				))
	);
}

function declarationFor(
	variable: string,
	declarations: Declarations,
): string | undefined {
	return Object.keys(declarations).find((name) =>
		name.endsWith("_*")
			? variable.startsWith(name.slice(0, -1))
			: name === variable,
	);
}

export function gatedTestFindings(
	gates: Gates,
	runs: readonly TestRun[],
	declarations: Declarations,
	read: (file: string) => string,
): LedgerFindings {
	const refused: string[] = [];
	const leftover: string[] = [];
	const used = new Set<string>();
	for (const [file, variables] of gates) {
		const setByLane = (variable: string): boolean =>
			runs.some((run) => run.sets.has(variable) && runsFile(run, file));
		const problem = (variable: string): string | undefined => {
			if (setByLane(variable)) return undefined;
			const name = declarationFor(variable, declarations);
			const declaration = name === undefined ? undefined : declarations[name];
			if (name === undefined || declaration === undefined)
				return "gates a test, but no CI lane both sets it and runs this file";
			used.add(name);
			if ("providedBy" in declaration) {
				const { providedBy, mentioning = `test/${file.split("/test/")[1]}` } =
					declaration;
				return read(providedBy).includes(mentioning)
					? undefined
					: `is declared as provided by ${providedBy}, which does not mention ${mentioning}`;
			}
			if (!("alternativeTo" in declaration)) return undefined;
			const { alternativeTo } = declaration;
			return variables.has(alternativeTo) &&
				problem(alternativeTo) === undefined
				? undefined
				: `is declared an alternative to ${alternativeTo}, which CI does not provide for this file`;
		};
		for (const variable of variables) {
			const found = problem(variable);
			if (found !== undefined) refused.push(`${file}: ${variable} ${found}`);
		}
	}
	for (const [name, { reason }] of Object.entries(declarations)) {
		if (!used.has(name))
			leftover.push(
				`${name}: declared, but every test it gates is covered by a CI lane; remove the declaration`,
			);
		if (reason.trim() === "")
			refused.push(`${name}: declared without a reason`);
	}
	return { refused, leftover };
}

export function leftOutTestFindings(
	gates: Gates,
	runs: readonly TestRun[],
	manifests: readonly Manifest[],
	declarations: Declarations,
	tree: Tree,
): string[] {
	const cannotRunInCi = (file: string): boolean => {
		const variables = [...(gates.get(file) ?? [])];
		return (
			variables.length > 0 &&
			variables.every((variable) => {
				const name = declarationFor(variable, declarations);
				const declaration = name === undefined ? undefined : declarations[name];
				return declaration !== undefined && "needs" in declaration;
			})
		);
	};
	return manifests.flatMap(({ dir, name, scripts }) => {
		if (name === "" || scripts.test === undefined) return [];
		const own = ciTestRuns([`pnpm --filter ${name} run test`], manifests, tree);
		if (own.length === 0) return [];
		return tree.files
			.filter(
				(file) =>
					TEST_FILE.test(file) &&
					file.startsWith(`${dir}/`) &&
					!cannotRunInCi(file) &&
					![...own, ...runs].some((run) => runsFile(run, file)),
			)
			.map((file) => `${file}: the test script of ${dir} leaves it out`);
	});
}

export function trackedGatedTestFindings(
	rootScripts: Readonly<Record<string, string>>,
	callers: readonly string[],
): LedgerFindings & Readonly<{ leftOut: readonly string[] }> {
	const tree = {
		files: gitLsFiles([
			"--",
			"*.ts",
			"*.tsx",
			"*.mts",
			":!external",
			":!scripts/test/fixtures",
		]),
		read: (file: string) => readFileSync(file, "utf8"),
	};
	const manifests = [
		{ dir: ".", name: "", scripts: rootScripts },
		...readWorkspaceInventory(),
	];
	const runs = ciTestRuns(callers, manifests, tree);
	const gates = gatedTests(tree);
	return {
		...gatedTestFindings(gates, runs, GATE_DECLARATIONS, tree.read),
		leftOut: leftOutTestFindings(
			gates,
			runs,
			manifests,
			GATE_DECLARATIONS,
			tree,
		),
	};
}
