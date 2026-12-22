import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";

type PackageManager = "pnpm" | "npm" | "npx";
type Argument = string | typeof UNKNOWN;
type Requirement = { readonly command: string; readonly flag: string };

const UNKNOWN = Symbol("unknown");
const STRING_QUOTES = new Set(["'", '"']);
const PACKAGE_MANAGER = /(?:^|[\\/])(pnpm|npm|npx)(?:\.cmd|\.exe)?$/u;
const SHELL_COMMAND_CALLEES = new Set(["exec", "execSync"]);
const LAUNCHER_CALLEES = new Set([
	"exec",
	"execFile",
	"execFileSync",
	"execSync",
	"spawn",
	"spawnSync",
]);
const PURGE_FLAG = "--config.confirmModulesPurge=false";
const PURGE_FLAGS = new Set([PURGE_FLAG]);
const PNPM_MODULE_COMMANDS = new Set([
	"add",
	"dedupe",
	"i",
	"install",
	"install-test",
	"it",
	"link",
	"ln",
	"prune",
	"rb",
	"rebuild",
	"remove",
	"rm",
	"un",
	"uninstall",
	"unlink",
	"up",
	"update",
	"upgrade",
]);
const PNPM_VALUE_OPTIONS = new Set(["-C", "--dir", "-F", "--filter"]);
const NPM_VALUE_OPTIONS = new Set(["-C", "--prefix", "-w", "--workspace"]);
const NPX_VALUE_OPTIONS = new Set(["-c", "--call", "-p", "--package"]);
const NPM_EXEC_COMMANDS = new Set(["exec", "x"]);
const NPM_INIT_COMMANDS = new Set(["create", "init", "innit"]);
const COMMAND_KEYS = new Set(["command", "file"]);
const ARGV_KEYS = new Set(["args", "argv"]);
const YES_FLAGS = new Set(["--yes", "-y"]);
const YES_OR_NO_FLAGS = new Set(["--yes", "-y", "--no"]);

function packageManager(text: string): PackageManager | null {
	const name = PACKAGE_MANAGER.exec(text)?.[1];
	return name === "pnpm" || name === "npm" || name === "npx" ? name : null;
}

function unwrap(node: ESTree.Node): ESTree.Node {
	let current = node;
	while (
		current.type === "TSAsExpression" ||
		current.type === "TSSatisfiesExpression" ||
		current.type === "TSNonNullExpression" ||
		current.type === "ParenthesizedExpression"
	) {
		current = current.expression;
	}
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
	seen: Set<Variable>,
): ESTree.Node | null {
	if (node.type !== "Identifier") return null;
	const variable = resolveVariable(sourceCode, node);
	if (variable === null || seen.has(variable) || variable.defs.length !== 1)
		return null;
	seen.add(variable);
	const definition = variable.defs[0]?.node;
	if (
		definition?.type !== "VariableDeclarator" ||
		definition.id.type !== "Identifier" ||
		!definition.init
	)
		return null;
	const declaration = definition.parent;
	return declaration?.type === "VariableDeclaration" &&
		declaration.kind === "const"
		? definition.init
		: null;
}

function stringLiteral(node: ESTree.Node): string | null {
	return node.type === "Literal" && STRING_QUOTES.has(node.raw?.[0] ?? "")
		? String(node.value)
		: null;
}

function word(argument: Argument | undefined): string | null {
	return argument === undefined || argument === UNKNOWN ? null : argument;
}

function stringValue(
	sourceCode: SourceCode,
	node: ESTree.Node,
	seen: Set<Variable>,
): string | null {
	const expression = unwrap(node);
	if (expression.type === "Literal") return stringLiteral(expression);
	if (
		expression.type === "TemplateLiteral" &&
		expression.expressions.length === 0
	) {
		return expression.quasis.map((quasi) => quasi.value.cooked ?? "").join("");
	}
	const init = constInit(sourceCode, expression, seen);
	return init === null ? null : stringValue(sourceCode, init, seen);
}

function commandManager(
	sourceCode: SourceCode,
	node: ESTree.Node,
): PackageManager | null {
	const expression = unwrap(node);
	if (expression.type === "ConditionalExpression") {
		return (
			commandManager(sourceCode, expression.consequent) ??
			commandManager(sourceCode, expression.alternate)
		);
	}
	const text = stringValue(sourceCode, expression, new Set());
	return text === null ? null : packageManager(text);
}

function isObjectFreeze(
	sourceCode: SourceCode,
	node: ESTree.CallExpression,
): boolean {
	const callee = node.callee;
	return (
		callee.type === "MemberExpression" &&
		!callee.computed &&
		callee.object.type === "Identifier" &&
		callee.object.name === "Object" &&
		!resolveVariable(sourceCode, callee.object)?.defs.length &&
		callee.property.type === "Identifier" &&
		callee.property.name === "freeze"
	);
}

function argvOf(
	sourceCode: SourceCode,
	node: ESTree.Node,
	seen: Set<Variable>,
): Argument[] | null {
	const expression = unwrap(node);
	if (
		expression.type === "CallExpression" &&
		isObjectFreeze(sourceCode, expression)
	) {
		const [frozen] = expression.arguments;
		return frozen === undefined || frozen.type === "SpreadElement"
			? null
			: argvOf(sourceCode, frozen, seen);
	}
	if (expression.type === "ArrayExpression") {
		const argv: Argument[] = [];
		for (const element of expression.elements) {
			if (element === null) argv.push(UNKNOWN);
			else if (element.type === "SpreadElement")
				argv.push(...(argvOf(sourceCode, element.argument, seen) ?? [UNKNOWN]));
			else argv.push(stringValue(sourceCode, element, new Set()) ?? UNKNOWN);
		}
		return argv;
	}
	const init = constInit(sourceCode, expression, seen);
	return init === null ? null : argvOf(sourceCode, init, seen);
}

function shellArgv(
	sourceCode: SourceCode,
	node: ESTree.Node,
): Argument[] | null {
	const expression = unwrap(node);
	const words = (text: string) =>
		text.split(/\s+/u).filter((word) => word !== "");
	if (expression.type === "TemplateLiteral") {
		const argv: Argument[] = [];
		expression.quasis.forEach((quasi, index) => {
			argv.push(...words(quasi.value.cooked ?? ""));
			if (index < expression.expressions.length) argv.push(UNKNOWN);
		});
		return argv;
	}
	const text = stringValue(sourceCode, expression, new Set());
	return text === null ? null : words(text);
}

function firstPositional(
	argv: readonly Argument[],
	from: number,
	valueOptions: ReadonlySet<string>,
): number | null {
	for (let index = from; index < argv.length; index += 1) {
		const argument = argv[index];
		if (argument === UNKNOWN) return null;
		if (argument === undefined || argument === "--") return index;
		if (!argument.startsWith("-")) return index;
		if (valueOptions.has(argument)) index += 1;
	}
	return argv.length;
}

function carries(
	argv: readonly Argument[],
	from: number,
	to: number,
	flags: ReadonlySet<string>,
): boolean | null {
	let unknown = false;
	for (let index = from; index < to; index += 1) {
		const argument = argv[index];
		if (argument === "--") break;
		if (argument === UNKNOWN) unknown = true;
		else if (argument !== undefined && flags.has(argument)) return true;
	}
	return unknown ? null : false;
}

function pnpmRequirement(argv: readonly Argument[]): Requirement | null {
	const position = firstPositional(argv, 0, PNPM_VALUE_OPTIONS);
	if (position === null) return null;
	const subcommand = word(argv[position]);
	if (subcommand === null || !PNPM_MODULE_COMMANDS.has(subcommand)) return null;
	if (carries(argv, 0, argv.length, PURGE_FLAGS) !== false) return null;
	return { command: `pnpm ${subcommand}`, flag: PURGE_FLAG };
}

function npxRequirement(argv: readonly Argument[]): Requirement | null {
	const position = firstPositional(argv, 0, NPX_VALUE_OPTIONS);
	if (position === null || position === argv.length) return null;
	if (argv[position] === "--" && position + 1 === argv.length) return null;
	return carries(argv, 0, position, YES_OR_NO_FLAGS) === false
		? { command: "npx", flag: "--yes" }
		: null;
}

function npmRequirement(argv: readonly Argument[]): Requirement | null {
	const position = firstPositional(argv, 0, NPM_VALUE_OPTIONS);
	if (position === null) return null;
	const subcommand = word(argv[position]);
	if (subcommand === null) return null;
	const flags = NPM_EXEC_COMMANDS.has(subcommand)
		? YES_OR_NO_FLAGS
		: NPM_INIT_COMMANDS.has(subcommand)
			? YES_FLAGS
			: null;
	if (flags === null) return null;
	const target = firstPositional(argv, position + 1, NPX_VALUE_OPTIONS);
	if (target === null) return null;
	return carries(argv, 0, target, flags) === false
		? { command: `npm ${subcommand}`, flag: "--yes" }
		: null;
}

function requirement(
	manager: PackageManager,
	argv: readonly Argument[],
): Requirement | null {
	if (manager === "pnpm") return pnpmRequirement(argv);
	if (manager === "npx") return npxRequirement(argv);
	return npmRequirement(argv);
}

function calleeName(
	sourceCode: SourceCode,
	callee: ESTree.Node,
): string | null {
	if (callee.type === "Identifier") {
		const definition = resolveVariable(sourceCode, callee)?.defs[0];
		if (definition?.type !== "ImportBinding") return callee.name;
		if (
			definition.parent?.type !== "ImportDeclaration" ||
			!["child_process", "node:child_process"].includes(
				definition.parent.source.value,
			) ||
			definition.node.type !== "ImportSpecifier"
		)
			return null;
		const imported = definition.node.imported;
		return imported.type === "Identifier" ? imported.name : imported.value;
	}
	if (
		callee.type === "MemberExpression" &&
		!callee.computed &&
		callee.property.type === "Identifier"
	) {
		if (callee.property.name === "exec") {
			const owner = unwrap(callee.object);
			const value = constInit(sourceCode, owner, new Set()) ?? owner;
			if (value.type === "Literal" && "regex" in value) return null;
		}
		return callee.property.name;
	}
	return null;
}

function propertyKey(property: ESTree.Node): string | null {
	if (property.type !== "Property" || property.computed) return null;
	if (property.key.type === "Identifier") return property.key.name;
	return stringLiteral(property.key);
}

function descriptorLaunch(
	sourceCode: SourceCode,
	node: ESTree.Node,
): Requirement | null {
	const expression = unwrap(node);
	if (expression.type !== "ObjectExpression") return null;
	let manager: PackageManager | null = null;
	let argv: Argument[] | null = null;
	for (const property of expression.properties) {
		if (property.type === "SpreadElement") {
			manager = null;
			argv = null;
			continue;
		}
		const key = propertyKey(property);
		if (key === null || property.type !== "Property") continue;
		if (COMMAND_KEYS.has(key))
			manager = commandManager(sourceCode, property.value);
		else if (ARGV_KEYS.has(key))
			argv = argvOf(sourceCode, property.value, new Set());
	}
	return manager === null || argv === null ? null : requirement(manager, argv);
}

function launch(
	sourceCode: SourceCode,
	node: ESTree.CallExpression | ESTree.NewExpression,
): Requirement | null {
	const argumentsList = node.arguments;
	if (argumentsList.length === 0) return null;
	const paired = argumentsList.length > 1 ? argumentsList : [];
	for (const [commandIndex, command] of paired.entries()) {
		if (command.type === "SpreadElement") continue;
		const manager = commandManager(sourceCode, command);
		if (manager === null) continue;
		for (const index of [commandIndex + 1, commandIndex - 1]) {
			const argument = argumentsList[index];
			if (argument === undefined || argument.type === "SpreadElement") continue;
			const argv = argvOf(sourceCode, argument, new Set());
			if (argv === null) continue;
			const found = requirement(manager, argv);
			if (found !== null) return found;
		}
	}
	const name = calleeName(sourceCode, node.callee);
	if (name !== null && LAUNCHER_CALLEES.has(name)) {
		for (const argument of argumentsList) {
			const found = descriptorLaunch(sourceCode, argument);
			if (found !== null) return found;
		}
	}
	const [first] = argumentsList;
	if (name === null || !SHELL_COMMAND_CALLEES.has(name) || first === undefined)
		return null;
	const shell = shellArgv(sourceCode, first);
	const head = word(shell?.[0]);
	const manager = head === null ? null : packageManager(head);
	return manager === null || shell === null
		? null
		: requirement(manager, shell.slice(1));
}

export const noInteractivePackageManagerSpawnRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Require pnpm, npm and npx child processes to carry the flags that keep them from prompting without a terminal.",
		},
		messages: {
			interactive:
				"`{{command}}` can prompt, and without a terminal it aborts or hangs. Add `{{flag}}` to its arguments (pnpm commands that install or purge modules take `--config.confirmModulesPurge=false`; `npx` and `npm exec` take `--yes` or `--no`, and `npm init` takes `--yes`, before the package name).",
		},
	},
	createOnce(context) {
		const check = (node: ESTree.CallExpression | ESTree.NewExpression) => {
			const found = launch(context.sourceCode, node);
			if (found !== null)
				context.report({ node, messageId: "interactive", data: { ...found } });
		};
		return { CallExpression: check, NewExpression: check };
	},
});
