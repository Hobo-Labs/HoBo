import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";

export type Identifier = Extract<ESTree.Node, { type: "Identifier" }>;
export type Literal = Extract<ESTree.Node, { type: "Literal" }>;
export type Property = Extract<ESTree.Node, { type: "Property" }>;
export type FunctionExpression = ESTree.Function & {
	type: "FunctionExpression";
};

export function resolveVariable(
	sourceCode: SourceCode,
	identifier: Identifier,
): Variable | null {
	let scope: Scope | null = sourceCode.getScope(identifier);
	while (scope !== null) {
		const variable = scope.set.get(identifier.name);
		if (variable !== undefined) return variable;
		scope = scope.upper;
	}
	return null;
}
