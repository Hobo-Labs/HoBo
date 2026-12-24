import {
	defineRule,
	type ESTree,
	type Scope,
	type Variable,
} from "@oxlint/plugins";
import type { Identifier } from "../shared/nodes.ts";

const GLOBAL_ROOTS = new Set([
	"process",
	"console",
	"globalThis",
	"global",
	"Date",
	"Math",
]);
const SNAPSHOT_WRITERS = new Set(["set", "push", "unshift"]);
const MAX_DERIVATION_DEPTH = 3;

type SourceText = (node: ESTree.Node) => string;

function normalizedText(text: string): string {
	return text.replaceAll(/\s+/gu, "").replaceAll("?.", ".");
}

function propertyName(member: ESTree.MemberExpression): string | undefined {
	return !member.computed && member.property.type === "Identifier"
		? member.property.name
		: undefined;
}

function rootOf(node: ESTree.Node): Identifier | undefined {
	let current: ESTree.Node = node;
	while (current.type === "MemberExpression") current = current.object;
	return current.type === "Identifier" ? current : undefined;
}

function globalPrefix(
	target: ESTree.Node,
	isGlobal: (node: Identifier) => boolean,
): string | undefined {
	if (target.type !== "MemberExpression") return undefined;
	const root = rootOf(target);
	if (root === undefined || !GLOBAL_ROOTS.has(root.name) || !isGlobal(root))
		return undefined;
	let first: ESTree.MemberExpression = target;
	while (first.object.type === "MemberExpression") first = first.object;
	const name = propertyName(first);
	return name === undefined ? root.name : `${root.name}.${name}`;
}

function isPathUnder(
	node: ESTree.Node,
	prefix: string,
	text: SourceText,
): boolean {
	const source = normalizedText(text(node));
	return (
		source === prefix ||
		source.startsWith(`${prefix}.`) ||
		source.startsWith(`${prefix}[`)
	);
}

function readsPrefix(
	node: ESTree.Node | null | undefined,
	prefix: string,
	text: SourceText,
): boolean {
	if (node === null || node === undefined) return false;
	switch (node.type) {
		case "MemberExpression":
		case "Identifier":
			return isPathUnder(node, prefix, text);
		case "ChainExpression":
			return readsPrefix(node.expression, prefix, text);
		case "TSAsExpression":
		case "TSNonNullExpression":
		case "TSSatisfiesExpression":
			return readsPrefix(node.expression, prefix, text);
		case "ObjectExpression":
			return node.properties.some((property) =>
				readsPrefix(
					property.type === "SpreadElement"
						? property.argument
						: property.value,
					prefix,
					text,
				),
			);
		case "ArrayExpression":
			return node.elements.some(
				(element) =>
					element !== null &&
					readsPrefix(
						element.type === "SpreadElement" ? element.argument : element,
						prefix,
						text,
					),
			);
		case "NewExpression":
			return node.arguments.some((argument) =>
				readsPrefix(argument, prefix, text),
			);
		case "CallExpression": {
			if (isPathUnder(node.callee, prefix, text)) return true;
			if (
				node.callee.type === "MemberExpression" &&
				readsPrefix(node.callee.object, prefix, text)
			)
				return true;
			return (
				node.callee.type === "MemberExpression" &&
				node.callee.object.type === "Identifier" &&
				node.arguments.some((argument) => readsPrefix(argument, prefix, text))
			);
		}
		default:
			return false;
	}
}

function resolve(identifier: Identifier, scope: Scope): Variable | undefined {
	for (let current: Scope | null = scope; current; current = current.upper) {
		const variable = current.set.get(identifier.name);
		if (variable !== undefined) return variable;
	}
	return undefined;
}

function snapshotVariable(value: ESTree.Node): Identifier | undefined {
	if (value.type === "Identifier") return value;
	if (value.type === "MemberExpression" && value.object.type === "Identifier")
		return value.object;
	if (
		value.type === "CallExpression" &&
		value.callee.type === "MemberExpression" &&
		value.callee.object.type === "Identifier" &&
		propertyName(value.callee) === "get"
	)
		return value.callee.object;
	return undefined;
}

function parentOf(node: ESTree.Node): ESTree.Node | undefined {
	return "parent" in node ? (node.parent ?? undefined) : undefined;
}

function variableSources(variable: Variable): ESTree.Node[] {
	const sources: ESTree.Node[] = [];
	for (const definition of variable.defs) {
		const declarator = definition.node;
		if (declarator.type !== "VariableDeclarator") continue;
		if (declarator.init) sources.push(declarator.init);
		const loop = parentOf(declarator)?.parent;
		if (loop?.type === "ForOfStatement" || loop?.type === "ForInStatement")
			sources.push(loop.right);
	}
	for (const reference of variable.references) {
		if (reference.writeExpr && !reference.init)
			sources.push(reference.writeExpr);
		const identifier = reference.identifier;
		const member = parentOf(identifier);
		if (member?.type !== "MemberExpression" || member.object !== identifier)
			continue;
		const usage = parentOf(member);
		if (
			usage?.type === "CallExpression" &&
			usage.callee === member &&
			SNAPSHOT_WRITERS.has(propertyName(member) ?? "")
		)
			sources.push(...usage.arguments);
		if (usage?.type === "AssignmentExpression" && usage.left === member)
			sources.push(usage.right);
	}
	return sources;
}

function isSnapshotOf(
	value: ESTree.Node,
	prefix: string,
	text: SourceText,
	scopeOf: (node: ESTree.Node) => Scope,
): boolean {
	const seen = new Set<Variable>();
	const pending: Array<{ readonly node: ESTree.Node; readonly depth: number }> =
		[{ node: value, depth: 0 }];
	while (pending.length > 0) {
		const next = pending.pop();
		if (next === undefined || next.depth > MAX_DERIVATION_DEPTH) continue;
		const identifier = snapshotVariable(next.node);
		if (identifier === undefined) continue;
		const variable = resolve(identifier, scopeOf(identifier));
		if (variable === undefined || seen.has(variable)) continue;
		seen.add(variable);
		for (const source of variableSources(variable)) {
			if (readsPrefix(source, prefix, text)) return true;
			const unwrapped =
				source.type === "CallExpression" && source.arguments[0]
					? source.arguments[0]
					: source;
			pending.push({ node: unwrapped, depth: next.depth + 1 });
		}
	}
	return false;
}

export const noLifoGlobalRestoreRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow restoring a saved value into process-global state (process.env, process.chdir, globalThis, console, Date, Math); save-then-restore is only correct when scopes close in LIFO order.",
		},
		messages: {
			lifoGlobalRestore:
				"Restoring a saved `{{target}}` assumes overlapping scopes close in LIFO order. Open an overlay from `@hobo/core/scoped-overlay` instead, or use `vi.stubEnv`/`vi.stubGlobal` in tests.",
		},
	},
	createOnce(context) {
		const text: SourceText = (node) => context.sourceCode.getText(node);
		const scopeOf = (node: ESTree.Node): Scope =>
			context.sourceCode.getScope(node);
		const isGlobal = (node: Identifier): boolean => {
			const variable = resolve(node, scopeOf(node));
			return variable === undefined || variable.defs.length === 0;
		};
		const report = (node: ESTree.Node, prefix: string): void =>
			context.report({
				node,
				messageId: "lifoGlobalRestore",
				data: { target: prefix },
			});
		return {
			AssignmentExpression(node) {
				if (node.operator !== "=") return;
				const prefix = globalPrefix(node.left, isGlobal);
				if (prefix === undefined) return;
				if (isSnapshotOf(node.right, prefix, text, scopeOf))
					report(node, prefix);
			},
			CallExpression(node) {
				const callee = node.callee;
				if (callee.type !== "MemberExpression") return;
				const owner = callee.object;
				const method = propertyName(callee);
				if (
					method === "chdir" &&
					owner.type === "Identifier" &&
					owner.name === "process" &&
					isGlobal(owner)
				) {
					const [directory] = node.arguments;
					if (
						directory &&
						isSnapshotOf(directory, "process.cwd", text, scopeOf)
					)
						report(node, "process.cwd");
					return;
				}
				if (
					method === "assign" &&
					owner.type === "Identifier" &&
					owner.name === "Object" &&
					isGlobal(owner)
				) {
					const [target, ...values] = node.arguments;
					if (target === undefined) return;
					const prefix =
						target.type === "MemberExpression"
							? globalPrefix(target, isGlobal)
							: undefined;
					if (prefix === undefined) return;
					if (
						values.some((value) => isSnapshotOf(value, prefix, text, scopeOf))
					)
						report(node, prefix);
				}
			},
		};
	},
});
