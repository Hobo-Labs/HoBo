import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";

const HTTP_MODULES = new Set(["http", "node:http"]);
const LOOPBACK_NAME = /^(?:127(?:\.[0-9]{1,3}){3}|localhost|::1|\[::1\])$/iu;
const GUARDS = new Set(["guardLoopbackRequests", "guardLoopbackProxyRequests"]);
const LISTEN = new Set(["listen"]);
const SUBSCRIBE = new Set(["on", "once", "addListener", "prependListener"]);

type Expression = ESTree.Expression | ESTree.SpreadElement | ESTree.Node;
type Resolution =
	| {
			readonly kind: "http";
			readonly servers: readonly ESTree.CallExpression[];
	  }
	| { readonly kind: "other" }
	| { readonly kind: "unresolved" };

function resolveVariable(
	sourceCode: SourceCode,
	identifier: ESTree.IdentifierReference,
): Variable | null {
	let scope: Scope | null = sourceCode.getScope(identifier);
	while (scope !== null) {
		const variable = scope.set.get(identifier.name);
		if (variable !== undefined) return variable;
		scope = scope.upper;
	}
	return null;
}

function unwrap(node: Expression): Expression {
	let current = node;
	while (
		current.type === "TSAsExpression" ||
		current.type === "TSSatisfiesExpression" ||
		current.type === "TSNonNullExpression" ||
		current.type === "ChainExpression" ||
		current.type === "AwaitExpression" ||
		current.type === "ParenthesizedExpression"
	)
		current =
			current.type === "AwaitExpression"
				? current.argument
				: current.expression;
	return current;
}

function assignedValues(
	sourceCode: SourceCode,
	identifier: ESTree.IdentifierReference,
): Expression[] {
	const variable = resolveVariable(sourceCode, identifier);
	if (variable === null) return [];
	const values: Expression[] = [];
	for (const definition of variable.defs) {
		if (
			definition.type === "Variable" &&
			definition.node.type === "VariableDeclarator" &&
			definition.node.init
		)
			values.push(definition.node.init);
		if (
			definition.type === "Parameter" &&
			definition.name.parent?.type === "AssignmentPattern"
		)
			values.push(definition.name.parent.right);
	}
	for (const reference of variable.references)
		if (reference.isWrite() && !reference.init && reference.writeExpr)
			values.push(reference.writeExpr);
	return values;
}

function isLoopbackValue(
	sourceCode: SourceCode,
	node: Expression,
	seen: Set<Expression>,
): boolean {
	const value = unwrap(node);
	if (seen.has(value)) return false;
	seen.add(value);
	if (value.type === "Literal") return LOOPBACK_NAME.test(String(value.value));
	if (value.type === "TemplateLiteral")
		return (
			value.expressions.length === 0 &&
			LOOPBACK_NAME.test(value.quasis[0]?.value.cooked ?? "")
		);
	if (value.type === "LogicalExpression")
		return (
			isLoopbackValue(sourceCode, value.left, seen) ||
			isLoopbackValue(sourceCode, value.right, seen)
		);
	if (value.type === "ConditionalExpression")
		return (
			isLoopbackValue(sourceCode, value.consequent, seen) ||
			isLoopbackValue(sourceCode, value.alternate, seen)
		);
	if (value.type === "ObjectExpression")
		return value.properties.some(
			(property) =>
				property.type === "Property" &&
				property.key.type === "Identifier" &&
				property.key.name === "host" &&
				isLoopbackValue(sourceCode, property.value, seen),
		);
	if (value.type === "Identifier")
		return assignedValues(sourceCode, value).some((assigned) =>
			isLoopbackValue(sourceCode, assigned, seen),
		);
	return false;
}

function importBinding(
	sourceCode: SourceCode,
	identifier: ESTree.IdentifierReference,
): { readonly source: string; readonly imported: string } | null {
	const definition = resolveVariable(sourceCode, identifier)?.defs[0];
	if (
		definition?.type !== "ImportBinding" ||
		definition.parent?.type !== "ImportDeclaration"
	)
		return null;
	const specifier = definition.node;
	const imported =
		specifier.type === "ImportSpecifier"
			? specifier.imported.type === "Identifier"
				? specifier.imported.name
				: specifier.imported.value
			: "*";
	return { source: definition.parent.source.value, imported };
}

function createServerModule(
	sourceCode: SourceCode,
	node: Expression,
): string | null {
	if (node.type !== "CallExpression") return null;
	const callee = unwrap(node.callee);
	if (callee.type === "Identifier") {
		const binding = importBinding(sourceCode, callee);
		return binding?.imported === "createServer" ? binding.source : null;
	}
	if (
		callee.type === "MemberExpression" &&
		!callee.computed &&
		callee.property.type === "Identifier" &&
		callee.property.name === "createServer"
	) {
		const object = unwrap(callee.object);
		if (object.type !== "Identifier") return null;
		const binding = importBinding(sourceCode, object);
		return binding?.imported === "*" || binding?.imported === "default"
			? binding.source
			: null;
	}
	return null;
}

function isGuarded(node: Expression): boolean {
	const value = unwrap(node);
	if (value.type !== "CallExpression") return false;
	const callee = unwrap(value.callee);
	return callee.type === "Identifier" && GUARDS.has(callee.name);
}

function isHandler(node: Expression): boolean {
	const value = unwrap(node);
	return value.type !== "ObjectExpression" && value.type !== "SpreadElement";
}

function enclosingFunctionName(
	node: ESTree.Node,
): ESTree.BindingIdentifier | null {
	let current: ESTree.Node | null = node.parent ?? null;
	while (current !== null) {
		if (current.type === "FunctionDeclaration") return current.id;
		if (
			current.type === "ArrowFunctionExpression" ||
			current.type === "FunctionExpression"
		) {
			const holder = current.parent;
			return holder?.type === "VariableDeclarator" &&
				holder.id.type === "Identifier"
				? holder.id
				: null;
		}
		current = current.parent ?? null;
	}
	return null;
}

function parameterArguments(
	sourceCode: SourceCode,
	identifier: ESTree.IdentifierReference,
): Expression[] | null {
	const definition = resolveVariable(sourceCode, identifier)?.defs[0];
	if (definition?.type !== "Parameter") return null;
	const owner = definition.node;
	if (!("params" in owner)) return null;
	const index = owner.params.findIndex(
		(parameter) =>
			(parameter.type === "Identifier" && parameter.name === identifier.name) ||
			(parameter.type === "AssignmentPattern" &&
				parameter.left.type === "Identifier" &&
				parameter.left.name === identifier.name),
	);
	const name =
		owner.type === "FunctionDeclaration"
			? owner.id
			: enclosingFunctionName(owner.body);
	if (index < 0 || name === null) return null;
	const callable = resolveVariable(sourceCode, name);
	if (callable === null) return null;
	const passed: Expression[] = [];
	for (const reference of callable.references) {
		const call = reference.identifier.parent;
		if (call?.type !== "CallExpression" || call.callee !== reference.identifier)
			return null;
		const argument = call.arguments[index];
		if (argument === undefined) return null;
		passed.push(argument);
	}
	return passed.length > 0 ? passed : null;
}

function resolveServers(
	sourceCode: SourceCode,
	receiver: Expression,
	seen: Set<Expression>,
): Resolution {
	const value = unwrap(receiver);
	if (seen.has(value)) return { kind: "unresolved" };
	seen.add(value);
	if (value.type === "ConditionalExpression")
		return combine([
			resolveServers(sourceCode, value.consequent, seen),
			resolveServers(sourceCode, value.alternate, seen),
		]);
	const module = createServerModule(sourceCode, value);
	if (module !== null && value.type === "CallExpression")
		return HTTP_MODULES.has(module)
			? { kind: "http", servers: [value] }
			: { kind: "other" };
	if (value.type !== "Identifier") return { kind: "unresolved" };
	const passed = parameterArguments(sourceCode, value);
	const candidates = passed ?? assignedValues(sourceCode, value);
	if (candidates.length === 0) return { kind: "unresolved" };
	return combine(
		candidates.map((candidate) => resolveServers(sourceCode, candidate, seen)),
	);
}

function combine(resolutions: readonly Resolution[]): Resolution {
	if (resolutions.some((resolution) => resolution.kind === "unresolved"))
		return { kind: "unresolved" };
	const servers = resolutions.flatMap((resolution) =>
		resolution.kind === "http" ? resolution.servers : [],
	);
	return servers.length > 0 ? { kind: "http", servers } : { kind: "other" };
}

function memberCall(
	node: ESTree.CallExpression,
	names: ReadonlySet<string>,
): ESTree.Expression | null {
	const callee = unwrap(node.callee);
	if (
		callee.type !== "MemberExpression" ||
		callee.computed ||
		callee.property.type !== "Identifier" ||
		!names.has(callee.property.name)
	)
		return null;
	return callee.object;
}

export const requireLoopbackGuardRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Require createServer handlers of loopback HTTP listeners to be wrapped in guardLoopbackRequests or guardLoopbackProxyRequests from @hobo/core/loopback.",
		},
		messages: {
			unguarded:
				"This loopback HTTP server answers requests without the shared Host and Origin guard. Create it with `createServer(guardLoopbackRequests(handler))` from `@hobo/core/loopback`, or `guardLoopbackProxyRequests` for a forward proxy.",
			unresolved:
				"Cannot see which server listens on loopback here. Create it in this module with `createServer(guardLoopbackRequests(handler))` from `@hobo/core/loopback`, or `guardLoopbackProxyRequests` for a forward proxy.",
			unguardedListener:
				"This request listener on a loopback HTTP server bypasses the shared Host and Origin guard. Pass `guardLoopbackRequests(listener)` from `@hobo/core/loopback`, or `guardLoopbackProxyRequests` for a forward proxy.",
		},
	},
	create(context) {
		const sourceCode = context.sourceCode;
		const loopbackServers = new Set<ESTree.CallExpression>();
		const reported = new Set<ESTree.CallExpression>();
		const listeners: {
			readonly servers: readonly ESTree.CallExpression[];
			readonly node: ESTree.CallExpression;
		}[] = [];
		return {
			CallExpression(node) {
				const listening = memberCall(node, LISTEN);
				if (listening !== null) {
					if (
						!node.arguments.some((argument) =>
							isLoopbackValue(sourceCode, argument, new Set()),
						)
					)
						return;
					const resolution = resolveServers(sourceCode, listening, new Set());
					if (resolution.kind === "unresolved")
						context.report({ node, messageId: "unresolved" });
					if (resolution.kind !== "http") return;
					for (const server of resolution.servers) {
						loopbackServers.add(server);
						if (
							reported.has(server) ||
							!server.arguments.some(isHandler) ||
							server.arguments.some(isGuarded)
						)
							continue;
						reported.add(server);
						context.report({ node: server, messageId: "unguarded" });
					}
					return;
				}
				const subscribed = memberCall(node, SUBSCRIBE);
				const event = node.arguments[0];
				const listener = node.arguments[1];
				if (
					subscribed === null ||
					event?.type !== "Literal" ||
					event.value !== "request"
				)
					return;
				if (listener === undefined || isGuarded(listener)) return;
				const resolution = resolveServers(sourceCode, subscribed, new Set());
				if (resolution.kind === "http")
					listeners.push({ servers: resolution.servers, node });
			},
			"Program:exit"() {
				for (const { servers, node } of listeners)
					if (servers.some((server) => loopbackServers.has(server)))
						context.report({ node, messageId: "unguardedListener" });
			},
		};
	},
});
