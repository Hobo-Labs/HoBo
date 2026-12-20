import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";

export function unwrapExpression(
	expression: ESTree.Expression,
): ESTree.Expression {
	let current = expression;
	while (
		current.type === "ParenthesizedExpression" ||
		current.type === "TSAsExpression" ||
		current.type === "TSSatisfiesExpression" ||
		current.type === "TSTypeAssertion" ||
		current.type === "TSNonNullExpression" ||
		current.type === "ChainExpression"
	) {
		current = current.expression;
	}
	return current;
}

export function resolveVariable(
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

const STRING_LITERAL = /^["']/u;

export function propertyName(member: ESTree.MemberExpression): string | null {
	const property = member.property;
	if (!member.computed && property.type === "Identifier") return property.name;
	if (
		member.computed &&
		property.type === "Literal" &&
		STRING_LITERAL.test(property.raw ?? "")
	)
		return String(property.value);
	return null;
}

export function calleeName(call: ESTree.CallExpression): string | null {
	const callee = unwrapExpression(call.callee);
	if (callee.type === "Identifier") return callee.name;
	if (callee.type === "MemberExpression") return propertyName(callee);
	return null;
}
