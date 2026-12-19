import { defineRule, type ESTree } from "@oxlint/plugins";

const ORDERING = new Set(["<", "<=", ">", ">="]);
const FRESHNESS_FUNCTION = "isFresh";

function isDateNowCall(node: ESTree.Node): boolean {
	if (node.type !== "CallExpression" || node.arguments.length !== 0)
		return false;
	const callee = node.callee;
	return (
		callee.type === "MemberExpression" &&
		!callee.computed &&
		callee.object.type === "Identifier" &&
		callee.object.name === "Date" &&
		callee.property.type === "Identifier" &&
		callee.property.name === "now"
	);
}

function isElapsedSinceStamp(node: ESTree.Node): boolean {
	return (
		node.type === "BinaryExpression" &&
		node.operator === "-" &&
		isDateNowCall(node.left)
	);
}

function enclosingFunctionName(
	ancestors: readonly ESTree.Node[],
): string | undefined {
	for (let index = ancestors.length - 1; index >= 0; index -= 1) {
		const ancestor = ancestors[index];
		if (ancestor === undefined) continue;
		if (ancestor.type === "FunctionDeclaration") return ancestor.id?.name;
		if (
			ancestor.type === "VariableDeclarator" &&
			ancestor.id.type === "Identifier"
		) {
			const init = ancestor.init;
			if (
				init?.type === "ArrowFunctionExpression" ||
				init?.type === "FunctionExpression"
			)
				return ancestor.id.name;
		}
	}
	return undefined;
}

export const noUnguardedFreshnessRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow comparing `Date.now() - stamp` with a window; call `isFresh` from `@hobo/core/freshness` or compare against a deadline.",
		},
		messages: {
			unguardedFreshness:
				"`Date.now() - stamp` accepts a stamp dated in the future. Call `isFresh(stamp, now, ttl, skew)` from `@hobo/core/freshness`, or compare `Date.now()` with a deadline computed once.",
		},
	},
	createOnce(context) {
		return {
			BinaryExpression(node) {
				if (!ORDERING.has(node.operator)) return;
				if (!isElapsedSinceStamp(node.left) && !isElapsedSinceStamp(node.right))
					return;
				if (
					enclosingFunctionName(context.sourceCode.getAncestors(node)) ===
					FRESHNESS_FUNCTION
				)
					return;
				context.report({ node, messageId: "unguardedFreshness" });
			},
		};
	},
});
