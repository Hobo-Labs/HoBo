import {
	defineRule,
	type ESTree,
	type Scope,
	type SourceCode,
} from "@oxlint/plugins";

const STRIPPERS = new Set(["stripReservedHeaders", "mintReservedHeaders"]);
const FORWARDERS = new Set(["fetch", "httpProxy", "proxy", "forward"]);
const CALLER_REQUEST_NAMES = new Set([
	"request",
	"req",
	"input",
	"incoming",
	"inbound",
	"original",
]);
const CALLER_REQUEST_TYPES = new Set([
	"Request",
	"IncomingMessage",
	"RequestInfo",
	"FetchEvent",
]);

function unwrap(node: ESTree.Node): ESTree.Node {
	let current = node;
	while (
		current.type === "TSAsExpression" ||
		current.type === "TSNonNullExpression" ||
		current.type === "TSSatisfiesExpression" ||
		current.type === "ChainExpression" ||
		current.type === "AwaitExpression"
	)
		current =
			current.type === "AwaitExpression"
				? current.argument
				: current.expression;
	return current;
}

function memberName(node: ESTree.Node): string | undefined {
	if (node.type !== "MemberExpression" || node.computed) return undefined;
	return node.property.type === "Identifier" ? node.property.name : undefined;
}

function calleeName(callee: ESTree.Node): string | undefined {
	if (callee.type === "Identifier") return callee.name;
	return memberName(callee);
}

function annotationName(parameter: ESTree.Node): string | undefined {
	const target =
		parameter.type === "AssignmentPattern" ? parameter.left : parameter;
	if (target.type !== "Identifier") return undefined;
	const annotation = target.typeAnnotation?.typeAnnotation;
	if (annotation === undefined) return undefined;
	if (annotation.type === "TSTypeReference") {
		const name = annotation.typeName;
		if (name.type === "Identifier") return name.name;
		if (name.type === "TSQualifiedName") return name.right.name;
	}
	if (annotation.type === "TSUnionType") {
		for (const member of annotation.types)
			if (
				member.type === "TSTypeReference" &&
				member.typeName.type === "Identifier" &&
				CALLER_REQUEST_TYPES.has(member.typeName.name)
			)
				return member.typeName.name;
	}
	return undefined;
}

function declaringParameter(
	sourceCode: SourceCode,
	identifier: ESTree.Node & { name: string },
): ESTree.Node | undefined {
	let scope: Scope | null = sourceCode.getScope(identifier);
	while (scope !== null) {
		const variable = scope.set.get(identifier.name);
		if (variable !== undefined) {
			const definition = variable.defs[0];
			return definition?.type === "Parameter" ? definition.name : undefined;
		}
		scope = scope.upper;
	}
	return undefined;
}

function declaredInit(
	sourceCode: SourceCode,
	identifier: ESTree.Node & { name: string },
): ESTree.Node | undefined {
	let scope: Scope | null = sourceCode.getScope(identifier);
	while (scope !== null) {
		const variable = scope.set.get(identifier.name);
		if (variable !== undefined) {
			const definition = variable.defs[0];
			if (
				variable.defs.length === 1 &&
				definition?.node.type === "VariableDeclarator" &&
				definition.node.init
			)
				return definition.node.init;
			return undefined;
		}
		scope = scope.upper;
	}
	return undefined;
}

function isCallerRequest(sourceCode: SourceCode, node: ESTree.Node): boolean {
	const object = unwrap(node);
	if (object.type !== "Identifier") return false;
	const parameter = declaringParameter(sourceCode, object);
	if (parameter === undefined) return false;
	const annotated = annotationName(parameter);
	if (annotated === undefined) return CALLER_REQUEST_NAMES.has(object.name);
	return CALLER_REQUEST_TYPES.has(annotated);
}

function callerHeadersSource(
	sourceCode: SourceCode,
	node: ESTree.Node,
): boolean {
	const expression = unwrap(node);
	if (
		memberName(expression) === "headers" &&
		expression.type === "MemberExpression"
	)
		return isCallerRequest(sourceCode, expression.object);
	if (
		expression.type === "CallExpression" &&
		expression.callee.type === "MemberExpression"
	) {
		const method = memberName(expression.callee);
		if (method === "entries" || method === "keys")
			return callerHeadersSource(sourceCode, expression.callee.object);
	}
	return false;
}

function copiesCallerHeaders(
	sourceCode: SourceCode,
	node: ESTree.Node,
	depth = 0,
): boolean {
	const expression = unwrap(node);
	if (callerHeadersSource(sourceCode, expression)) return true;
	if (
		expression.type === "NewExpression" &&
		calleeName(expression.callee) === "Headers"
	) {
		const [init] = expression.arguments;
		return init !== undefined && copiesCallerHeaders(sourceCode, init, depth);
	}
	if (expression.type === "CallExpression") {
		const name = calleeName(expression.callee);
		if (name !== undefined && STRIPPERS.has(name)) return false;
		if (name === "fromEntries") {
			const [entries] = expression.arguments;
			return (
				entries !== undefined && copiesCallerHeaders(sourceCode, entries, depth)
			);
		}
		return false;
	}
	if (
		expression.type === "ArrayExpression" ||
		expression.type === "ObjectExpression"
	) {
		const members =
			expression.type === "ArrayExpression"
				? expression.elements
				: expression.properties;
		return members.some(
			(member) =>
				member?.type === "SpreadElement" &&
				copiesCallerHeaders(sourceCode, member.argument, depth),
		);
	}
	if (expression.type === "ConditionalExpression")
		return (
			copiesCallerHeaders(sourceCode, expression.consequent, depth) ||
			copiesCallerHeaders(sourceCode, expression.alternate, depth)
		);
	if (expression.type === "Identifier" && depth < 2) {
		const init = declaredInit(sourceCode, expression);
		return (
			init !== undefined && copiesCallerHeaders(sourceCode, init, depth + 1)
		);
	}
	return false;
}

function headersProperty(
	node: ESTree.Node | undefined,
): ESTree.Node | undefined {
	if (node === undefined) return undefined;
	const expression = unwrap(node);
	if (expression.type !== "ObjectExpression") return undefined;
	for (const property of expression.properties)
		if (
			property.type === "Property" &&
			!property.computed &&
			((property.key.type === "Identifier" &&
				property.key.name === "headers") ||
				(property.key.type === "Literal" && property.key.value === "headers"))
		)
			return property.value;
	return undefined;
}

function forwardedInit(
	sourceCode: SourceCode,
	node: ESTree.Node | undefined,
): ESTree.Node | undefined {
	if (node === undefined) return undefined;
	const expression = unwrap(node);
	if (expression.type === "Identifier") {
		const init = declaredInit(sourceCode, expression);
		return init === undefined ? undefined : headersProperty(init);
	}
	return headersProperty(expression);
}

export const noUnstrippedHeaderForwardRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow forwarding a caller's headers to another component without `stripReservedHeaders` or `mintReservedHeaders` from `@hobo/core/reserved-headers`.",
		},
		messages: {
			unstripped:
				"This forwards the caller's headers, so the caller can forge HoBo's reserved `x-hobo-*` and `x-forwarded-*` headers. Pass them through `stripReservedHeaders` or `mintReservedHeaders` from `@hobo/core/reserved-headers` first.",
		},
	},
	createOnce(context) {
		const check = (init: ESTree.Node | undefined, at: ESTree.Node) => {
			const headers = forwardedInit(context.sourceCode, init);
			if (
				headers !== undefined &&
				copiesCallerHeaders(context.sourceCode, headers)
			)
				context.report({ node: headers ?? at, messageId: "unstripped" });
		};
		return {
			NewExpression(node) {
				if (calleeName(node.callee) === "Request")
					check(node.arguments[1], node);
			},
			CallExpression(node) {
				const name = calleeName(node.callee);
				if (name === undefined || !FORWARDERS.has(name)) return;
				for (const argument of node.arguments) check(argument, node);
			},
		};
	},
});
