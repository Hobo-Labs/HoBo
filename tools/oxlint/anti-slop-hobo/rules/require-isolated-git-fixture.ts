import { basename, dirname, join, relative, resolve } from "node:path";
import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";

const HELPER_PATH = resolve(
	import.meta.dirname,
	"../../../../test/setup/isolated-git-environment.ts",
);
const LAUNCHERS = new Set([
	"exec",
	"execFile",
	"execFileSync",
	"execSync",
	"fork",
	"spawn",
	"spawnSync",
]);
const SHELL_LAUNCHERS = new Set(["exec", "execSync"]);
const PROCESS_MODULES = new Set(["child_process", "node:child_process"]);
const SHELLS = new Set(["bash", "dash", "sh", "zsh"]);
const STRING_QUOTES = new Set(["'", '"']);
const GIT_IN_SHELL =
	/(?:^|[\n;&|({`]|\b(?:do|else|then)\s)\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:\S*\/)?git\s/u;

function unwrap(node: ESTree.Node): ESTree.Node {
	let current = node;
	while (
		current.type === "TSAsExpression" ||
		current.type === "TSSatisfiesExpression" ||
		current.type === "TSNonNullExpression" ||
		current.type === "ParenthesizedExpression"
	)
		current = current.expression;
	return current;
}

function resolveVariable(
	sourceCode: SourceCode,
	identifier: ESTree.Node & { name: string },
): Variable | null {
	let scope: Scope | null = sourceCode.getScope(identifier);
	while (scope !== null) {
		const variable = scope.set.get(identifier.name);
		if (variable !== undefined) return variable;
		scope = scope.upper;
	}
	return null;
}

function constInit(
	sourceCode: SourceCode,
	node: ESTree.Node,
): ESTree.Node | null {
	if (node.type !== "Identifier") return null;
	const definition = resolveVariable(sourceCode, node)?.defs[0]?.node;
	return definition?.type === "VariableDeclarator" &&
		definition.id.type === "Identifier" &&
		definition.parent?.type === "VariableDeclaration" &&
		definition.parent.kind === "const"
		? definition.init
		: null;
}

function text(sourceCode: SourceCode, node: ESTree.Node): string | null {
	const value = unwrap(node);
	const literal =
		value.type === "Identifier" ? constInit(sourceCode, value) : value;
	if (literal === null) return null;
	if (literal.type === "Literal" && STRING_QUOTES.has(literal.raw?.[0] ?? ""))
		return String(literal.value);
	if (literal.type === "TemplateLiteral")
		return literal.quasis.map((quasi) => quasi.value.cooked ?? "").join("$");
	return null;
}

function importedFrom(variable: Variable | null): string | null {
	const definition = variable?.defs[0];
	return definition?.type === "ImportBinding" &&
		definition.parent?.type === "ImportDeclaration"
		? definition.parent.source.value
		: null;
}

function calleeName(callee: ESTree.Node): string | null {
	if (callee.type === "Identifier") return callee.name;
	return callee.type === "MemberExpression" &&
		!callee.computed &&
		callee.property.type === "Identifier"
		? callee.property.name
		: null;
}

function launcherName(
	sourceCode: SourceCode,
	callee: ESTree.Node,
): string | null {
	if (callee.type === "Identifier") {
		const definition = resolveVariable(sourceCode, callee)?.defs[0];
		if (
			definition?.type === "ImportBinding" &&
			definition.node.type === "ImportSpecifier" &&
			definition.parent?.type === "ImportDeclaration" &&
			PROCESS_MODULES.has(definition.parent.source.value)
		) {
			const { imported } = definition.node;
			return imported.type === "Identifier" ? imported.name : imported.value;
		}
	}
	const name = calleeName(callee);
	return name !== null && LAUNCHERS.has(name) ? name : null;
}

function isGit(command: string): boolean {
	return /^git(?:\.exe)?$/u.test(basename(command));
}

function shellStartsGit(
	sourceCode: SourceCode,
	argv: ESTree.Node | undefined,
): boolean {
	const list = argv === undefined ? null : unwrap(argv);
	return (
		list?.type === "ArrayExpression" &&
		list.elements.some(
			(element) =>
				element !== null && GIT_IN_SHELL.test(text(sourceCode, element) ?? ""),
		)
	);
}

function contains(outer: ESTree.Node, inner: ESTree.Node): boolean {
	return outer.range[0] <= inner.range[0] && inner.range[1] <= outer.range[1];
}

export const requireIsolatedGitFixtureRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Require a test file that starts git to import the shared module that drops the inherited variables naming another repository.",
		},
		messages: {
			inherited:
				'This test starts git with whatever repository the caller\'s environment names: under a git hook GIT_DIR points at the checkout being committed, so `git init`, `git config` and `git commit` change it instead of the fixture. Make `import "{{specifier}}";` the first import of this file.',
		},
	},
	create(context) {
		const sourceCode = context.sourceCode;
		const filename = context.physicalFilename;
		let isolated = false;
		let firstImport = true;
		const launcherUses: ESTree.Node[] = [];
		const launches: ESTree.CallExpression[] = [];
		const wrapped: { call: ESTree.CallExpression; wrapper: ESTree.Node }[] = [];
		return {
			ImportDeclaration(node) {
				if (node.importKind === "type") return;
				if (PROCESS_MODULES.has(node.source.value))
					for (const variable of sourceCode.getDeclaredVariables(node))
						for (const reference of variable.references)
							launcherUses.push(reference.identifier);
				if (!firstImport) return;
				firstImport = false;
				if (!node.source.value.startsWith(".")) return;
				const target = join(dirname(filename), node.source.value);
				if (target.replace(/\.js$/u, ".ts") === HELPER_PATH) isolated = true;
			},
			CallExpression(node) {
				const launcher = launcherName(sourceCode, node.callee);
				const [command, argv] = node.arguments;
				if (command === undefined) return;
				const started = text(sourceCode, command);
				if (started === null) return;
				if (launcher !== null) {
					if (
						isGit(started) ||
						(SHELL_LAUNCHERS.has(launcher) && GIT_IN_SHELL.test(started)) ||
						(SHELLS.has(basename(started)) && shellStartsGit(sourceCode, argv))
					)
						launches.push(node);
				} else if (
					isGit(started) &&
					argv !== undefined &&
					node.callee.type === "Identifier"
				) {
					const variable = resolveVariable(sourceCode, node.callee);
					const source = importedFrom(variable);
					const wrapper = variable?.defs[0]?.node;
					if (source?.startsWith(".")) launches.push(node);
					else if (source === null && wrapper !== undefined)
						wrapped.push({ call: node, wrapper });
				}
			},
			"Program:exit"() {
				if (isolated) return;
				const throughWrappers = wrapped
					.filter(({ wrapper }) =>
						launcherUses.some((use) => contains(wrapper, use)),
					)
					.map(({ call }) => call);
				const [node] = [...launches, ...throughWrappers].sort(
					(a, b) => a.range[0] - b.range[0],
				);
				if (node === undefined) return;
				const specifier = relative(dirname(filename), HELPER_PATH);
				context.report({
					node,
					messageId: "inherited",
					data: {
						specifier: specifier.startsWith(".") ? specifier : `./${specifier}`,
					},
				});
			},
		};
	},
});
