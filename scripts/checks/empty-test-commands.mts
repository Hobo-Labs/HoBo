import { readFileSync } from "node:fs";
import { matchesGlob, posix } from "node:path";
import * as ts from "tsrs/ast";
import {
	isArrayLiteralExpression,
	isObjectLiteralExpression,
	isPropertyAssignment,
	isSpreadAssignment,
	isStringLiteralLikeNode,
} from "tsrs/ast/is";
import { withSourceFile } from "../lib/test-import-specifiers.mts";
import { isTestCategory, TEST_CATEGORIES } from "../lib/test-request.mts";
import { gitLsFiles } from "../lib/unit-test-selection.ts";
import { readWorkspaceInventory } from "../lib/workspace-packages.mts";

export type Manifest = Readonly<{
	dir: string;
	name: string;
	scripts: Readonly<Record<string, string>>;
}>;

export type Tree = Readonly<{
	files: readonly string[];
	read: (file: string) => string;
	categoryFiles: (category: string) => readonly string[];
}>;

type Command = Readonly<{ dir: string; words: readonly string[] }>;

const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const VITEST_CONFIG = /(?:^|\/)vitest[^/]*\.config\.[cm]?[jt]s$/u;
const DEFAULT_CONFIG = /^vitest\.config\.[cm]?[jt]s$/u;
const ASSIGNMENT = /^[A-Za-z_]\w*=/u;
const PASSES_EMPTY = /--pass-?with-?no-?tests(?!=false)/iu;
const SHELL_TOKEN =
	/&&|\|\||[;|()]|(?:"[^"]*"|'[^']*'|\$\{[^}]*\}|[^\s"';|&()])+/gu;
const VALUE_OPTIONS = new Set([
	"--config",
	"-c",
	"--exclude",
	"--filter",
	"--import",
	"--maxConcurrency",
	"--maxWorkers",
	"--pool",
	"--project",
	"--reporter",
	"--testNamePattern",
	"-t",
]);

export function shellCommands(script: string, dir: string): Command[] {
	const commands: Command[] = [];
	const outer: string[] = [];
	let current = dir;
	let words: string[] = [];
	const flush = () => {
		if (words[0] === "cd") current = posix.join(current, words[1] ?? ".");
		else if (words.length > 0) commands.push({ dir: current, words });
		words = [];
	};
	for (const [token] of script.matchAll(SHELL_TOKEN)) {
		if (!/^(?:&&|\|\||[;|()])$/u.test(token)) {
			words.push(token.replace(/["']/gu, ""));
			continue;
		}
		flush();
		if (token === "(") outer.push(current);
		if (token === ")") current = outer.pop() ?? dir;
	}
	flush();
	return commands;
}

function unwrap({ dir, words }: Command): Command {
	const start = words.findIndex((word) => !ASSIGNMENT.test(word));
	const rest = words.slice(Math.max(start, 0));
	if (rest[0] === "sh" && rest[1]?.endsWith("with-pinned-node.sh"))
		return unwrap({ dir, words: rest.slice(2) });
	if (rest[0] === "pnpm" && rest[1] === "exec")
		return unwrap({ dir, words: rest.slice(2) });
	return { dir, words: rest };
}

export function commandOptions(words: readonly string[]) {
	const values = new Map<string, string[]>();
	const positional: string[] = [];
	for (let index = 0; index < words.length; index += 1) {
		const word = words[index] ?? "";
		if (!word.startsWith("-")) {
			positional.push(word);
			continue;
		}
		const [name = "", inline] = word.split(/=(.*)/su, 2);
		const separate = inline === undefined && VALUE_OPTIONS.has(name);
		if (separate) index += 1;
		const value = separate ? words[index] : inline;
		values.set(name, [...(values.get(name) ?? []), value ?? "true"]);
	}
	return { values, positional };
}

function propertyNamed(node: ts.Node, name: string): ts.Expression[] {
	const found: ts.Expression[] = [];
	const visit = (child: ts.Node): void => {
		if (isPropertyAssignment(child) && child.name.getText() === name)
			found.push(child.initializer);
		child.forEachChild(visit);
	};
	visit(node);
	return found;
}

function configIncludes(source: string): string[] | undefined {
	return withSourceFile(source, "vitest.config.ts", (parsed) => {
		const patterns: string[] = [];
		for (const test of propertyNamed(parsed, "test")) {
			if (!isObjectLiteralExpression(test)) continue;
			for (const property of test.properties) {
				if (
					isSpreadAssignment(property) ||
					property.name.getText() !== "include"
				)
					continue;
				if (
					!isPropertyAssignment(property) ||
					!isArrayLiteralExpression(property.initializer)
				)
					return undefined;
				for (const element of property.initializer.elements) {
					if (!isStringLiteralLikeNode(element)) return undefined;
					patterns.push(element.text);
				}
			}
		}
		return patterns.length > 0 ? patterns : undefined;
	});
}

function allowsEmptyRun(source: string): boolean {
	return withSourceFile(source, "vitest.config.ts", (parsed) => {
		return propertyNamed(parsed, "passWithNoTests").some(
			(value) => value.kind !== ts.SyntaxKind.FalseKeyword,
		);
	});
}

function within(dir: string, files: readonly string[]) {
	if (dir === ".") return files;
	const prefix = `${dir}/`;
	return files
		.filter((file) => file.startsWith(prefix))
		.map((file) => file.slice(prefix.length));
}

const quoted = (words: readonly string[]) =>
	words.map((word) => `"${word}"`).join(", ");

function vitestProblem(
	dir: string,
	args: readonly string[],
	tree: Tree,
): string | undefined {
	const { values, positional } = commandOptions(args);
	const own = within(dir, tree.files);
	const named = values.get("--config") ?? values.get("-c");
	const config =
		named?.[0] === undefined
			? own
					.filter((file) => DEFAULT_CONFIG.test(file))
					.map((file) => posix.join(dir, file))[0]
			: posix.join(dir, named[0]);
	if (config !== undefined && !tree.files.includes(config))
		return `its config ${config} does not exist`;
	const includes =
		config === undefined ? undefined : configIncludes(tree.read(config));
	const excludes = values.get("--exclude") ?? [];
	const filters = positional.map((filter) => posix.normalize(filter));
	const selected = own.some(
		(file) =>
			(includes === undefined
				? TEST_FILE.test(file)
				: includes.some((pattern) => matchesGlob(file, pattern))) &&
			!excludes.some((pattern) => matchesGlob(file, pattern)) &&
			(filters.length === 0 || filters.some((filter) => file.includes(filter))),
	);
	if (selected) return undefined;
	return filters.length > 0
		? `no test file under ${dir} matches ${quoted(filters)}`
		: `no test file under ${dir} matches ${includes === undefined ? "Vitest's test names" : quoted(includes)}`;
}

function nodeTestProblem(
	dir: string,
	args: readonly string[],
	tree: Tree,
): string | undefined {
	const own = within(dir, tree.files);
	const missing = commandOptions(args).positional.filter((pattern) => {
		const normalized = posix.normalize(pattern);
		if (/^[a-zA-Z0-9_./-]+$/u.test(normalized) && own.includes(normalized))
			return false;
		return !own.some((file) => matchesGlob(file, normalized));
	});
	return missing.length > 0
		? `no file under ${dir} matches ${quoted(missing)}`
		: undefined;
}

function cucumberProblem(
	dir: string,
	args: readonly string[],
	tree: Tree,
): string | undefined {
	const [name] = commandOptions(args).values.get("--config") ?? [];
	if (name === undefined) return undefined;
	const config = posix.join(dir, name);
	if (!tree.files.includes(config))
		return `its config ${config} does not exist`;
	const paths = [
		...tree
			.read(config)
			.matchAll(/^\s*-\s*["']?([^"'\s]+\.feature)["']?\s*$/gmu),
	].flatMap(([, path]) => path ?? []);
	return within(dir, tree.files).some((file) =>
		paths.some((path) => matchesGlob(file, path)),
	)
		? undefined
		: `no feature file matches the paths in ${config}`;
}

function categoryProblem(
	args: readonly string[],
	tree: Tree,
): string | undefined {
	const [category = "unit"] =
		commandOptions(args).values.get("--category") ?? [];
	return tree.categoryFiles(category).length > 0
		? undefined
		: `test category "${category}" selects no file`;
}

function filterSelects(filter: string, manifest: Manifest): boolean {
	const plain = filter.replace(/^\.\.\.\^?|\^?\.\.\.$/gu, "");
	if (plain.startsWith("[") || plain !== filter) return true;
	return plain.startsWith(".")
		? matchesGlob(manifest.dir, posix.normalize(plain))
		: matchesGlob(manifest.name, plain);
}

function turboProblem(
	command: readonly string[],
	manifests: readonly Manifest[],
): string | undefined {
	const end = command.indexOf("--");
	const words = end < 0 ? command : command.slice(0, end);
	const filters = words.flatMap((word, index) => {
		if (word.startsWith("--filter=")) return [word.slice("--filter=".length)];
		return word === "--filter" || word === "-F" ? [words[index + 1] ?? ""] : [];
	});
	const wanted = filters.filter((filter) => !filter.startsWith("!"));
	const tasks = words.filter(
		(word, index) =>
			!word.startsWith("-") &&
			!["--filter", "-F"].includes(words[index - 1] ?? ""),
	);
	const missing = tasks.filter((task) => {
		const root = task.startsWith("//#");
		const name = root ? task.slice("//#".length) : task;
		return !manifests.some(
			(manifest) =>
				manifest.scripts[name] !== undefined &&
				(root
					? manifest.dir === "."
					: wanted.length === 0 ||
						wanted.some((filter) => filterSelects(filter, manifest))),
		);
	});
	return missing.length > 0
		? `no selected workspace declares the task ${quoted(missing)}`
		: undefined;
}

function pnpmFilterProblems(
	words: readonly string[],
	tree: Tree,
	manifests: readonly Manifest[],
): string[] {
	const filters: string[] = [];
	let index = 1;
	for (; words[index]?.startsWith("-"); index += 1) {
		const word = words[index] ?? "";
		if (word.startsWith("--filter=")) filters.push(word.slice(9));
		else if (word === "--filter" || word === "-F") {
			index += 1;
			filters.push(words[index] ?? "");
		}
	}
	if (filters.length === 0) return [];
	const [verb, ...rest] = words.slice(index);
	const script = verb === "run" ? rest[0] : verb;
	return filters.flatMap((filter) => {
		const selected = manifests.filter((manifest) =>
			filterSelects(filter, manifest),
		);
		if (selected.length === 0) return [`no workspace matches "${filter}"`];
		if (verb === "exec")
			return selected.flatMap(({ dir }) =>
				commandProblems({ dir, words: rest }, tree, manifests),
			);
		return script === undefined ||
			selected.some(({ scripts }) => scripts[script] !== undefined)
			? []
			: [`no workspace matching "${filter}" declares "${script}"`];
	});
}

function commandProblems(
	command: Command,
	tree: Tree,
	manifests: readonly Manifest[],
): string[] {
	const { dir, words } = unwrap(command);
	const [program, verb] = words;
	const has = (end: string) => words.findIndex((word) => word.endsWith(end));
	const one = (problem: string | undefined) => (problem ? [problem] : []);
	if (program === "vitest" && verb === "run")
		return one(vitestProblem(dir, words.slice(2), tree));
	if (program === "turbo" && verb === "run")
		return one(turboProblem(words.slice(2), manifests));
	if (program === "pnpm") return pnpmFilterProblems(words, tree, manifests);
	if (program !== "node") return [];
	const runner = has("scripts/dev/run-tests.ts");
	if (runner > 0) return one(categoryProblem(words.slice(runner + 1), tree));
	const cucumber = has("/cucumber.js");
	if (cucumber > 0)
		return one(cucumberProblem(dir, words.slice(cucumber + 1), tree));
	return words.includes("--test")
		? one(nodeTestProblem(dir, words.slice(1), tree))
		: [];
}

export function emptyTestCommandFindings(
	manifests: readonly Manifest[],
	tree: Tree,
): string[] {
	return [
		...manifests.flatMap(({ dir, scripts }) =>
			Object.entries(scripts).flatMap(([name, script]) =>
				[
					...(PASSES_EMPTY.test(script)
						? [
								"--passWithNoTests turns an empty selection into a pass; remove it",
							]
						: []),
					...shellCommands(script, dir).flatMap((command) =>
						commandProblems(command, tree, manifests),
					),
				].map(
					(problem) =>
						`${posix.join(dir, "package.json")}: ${name}: ${problem}`,
				),
			),
		),
		...tree.files
			.filter(
				(file) => VITEST_CONFIG.test(file) && allowsEmptyRun(tree.read(file)),
			)
			.map(
				(file) =>
					`${file}: passWithNoTests turns an empty selection into a pass; remove it`,
			),
	];
}

export function trackedEmptyTestCommandFindings(
	rootScripts: Readonly<Record<string, string>>,
): string[] {
	return emptyTestCommandFindings(
		[{ dir: ".", name: "", scripts: rootScripts }, ...readWorkspaceInventory()],
		{
			files: gitLsFiles(["--", ":!external"]),
			read: (file) => readFileSync(file, "utf8"),
			categoryFiles: (category) =>
				isTestCategory(category) ? gitLsFiles(TEST_CATEGORIES[category]) : [],
		},
	);
}
