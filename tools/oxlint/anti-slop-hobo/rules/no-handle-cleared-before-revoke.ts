import type { ESTree } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";

import {
	calleeName,
	type FunctionNode,
	functionName,
	namesRevocation,
} from "./no-not-found-as-revoked.ts";

const CLEARING_METHODS = new Set(["delete", "clear"]);

function isEmptyValue(node: ESTree.Node): boolean {
	if (node.type === "Identifier") return node.name === "undefined";
	return node.type === "Literal" && node.value === null;
}

function isHandle(node: ESTree.Node): boolean {
	return node.type === "Identifier" || node.type === "MemberExpression";
}

function clearsHandle(
	statement: ESTree.Node,
): statement is ESTree.ExpressionStatement {
	if (statement.type !== "ExpressionStatement") return false;
	const expression = statement.expression;
	if (expression.type === "AssignmentExpression")
		return (
			expression.operator === "=" &&
			isHandle(expression.left) &&
			isEmptyValue(expression.right)
		);
	if (expression.type === "UnaryExpression")
		return (
			expression.operator === "delete" &&
			expression.argument.type === "MemberExpression"
		);
	if (expression.type === "CallExpression")
		return (
			expression.callee.type === "MemberExpression" &&
			CLEARING_METHODS.has(calleeName(expression.callee) ?? "")
		);
	return false;
}

function clearedTarget(statement: ESTree.ExpressionStatement): ESTree.Node {
	const expression = statement.expression;
	if (expression.type === "AssignmentExpression") return expression.left;
	if (expression.type === "UnaryExpression") return expression.argument;
	if (
		expression.type === "CallExpression" &&
		expression.callee.type === "MemberExpression"
	)
		return expression.callee.object;
	return expression;
}

function readsHandle(
	node: ESTree.Node,
	handle: string,
	text: (part: ESTree.Node) => string,
): boolean {
	if (isFunction(node)) return false;
	if (node.type === "Identifier") return node.name === handle;
	if (node.type === "MemberExpression") {
		if (text(node) === handle) return true;
		return (
			readsHandle(node.object, handle, text) ||
			(node.computed && readsHandle(node.property, handle, text))
		);
	}
	return childNodes(node).some((child) => readsHandle(child, handle, text));
}

function copiesOf(
	earlier: readonly ESTree.Node[],
	handle: string,
	text: (part: ESTree.Node) => string,
): string[] {
	return earlier.flatMap((statement) =>
		statement.type === "VariableDeclaration"
			? statement.declarations.flatMap((declarator) =>
					declarator.id.type === "Identifier" &&
					declarator.init !== null &&
					declarator.init !== undefined &&
					readsHandle(declarator.init, handle, text)
						? [declarator.id.name]
						: [],
				)
			: [],
	);
}

function isFunction(node: ESTree.Node): boolean {
	return (
		node.type === "ArrowFunctionExpression" ||
		node.type === "FunctionDeclaration" ||
		node.type === "FunctionExpression"
	);
}

function childNodes(node: ESTree.Node): ESTree.Node[] {
	const children: ESTree.Node[] = [];
	for (const [key, value] of Object.entries(node)) {
		if (key === "parent") continue;
		const candidates = Array.isArray(value) ? value : [value];
		for (const candidate of candidates)
			if (
				candidate !== null &&
				candidate instanceof Object &&
				"type" in candidate &&
				Number.isInteger(candidate.start)
			)
				children.push(candidate);
	}
	return children;
}

function awaitsRevocation(
	node: ESTree.Node,
	anyAwait: boolean,
	usesHandle: (argument: ESTree.Node) => boolean,
): boolean {
	if (isFunction(node)) return false;
	if (node.type === "AwaitExpression") {
		if (anyAwait && usesHandle(node.argument)) return true;
		const argument =
			node.argument.type === "ChainExpression"
				? node.argument.expression
				: node.argument;
		if (
			argument.type === "CallExpression" &&
			namesRevocation(calleeName(argument.callee) ?? "") &&
			usesHandle(argument)
		)
			return true;
	}
	return childNodes(node).some((child) =>
		awaitsRevocation(child, anyAwait, usesHandle),
	);
}

export const noHandleClearedBeforeRevokeRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow clearing the only handle to a credential or session before the awaited revoke confirms, or in a finally block that also runs when the revoke fails.",
		},
		messages: {
			beforeRevoke:
				"This clears the handle before the revoke below has confirmed. If the revoke throws or times out, nothing is left to retry it and access stays live. Clear it only after a documented success, or after `requireAccessEnded` from `@hobo/core/revocation`.",
			inFinally:
				"This finally block clears the handle even when the revoke in the try block failed. Clear it after the revoke confirms, inside the try block.",
		},
	},
	createOnce(context) {
		const revoking: boolean[] = [];
		const inRevocation = () => revoking.at(-1) === true;
		const enter = (node: FunctionNode) => {
			const name = functionName(node);
			revoking.push(name !== undefined && namesRevocation(name));
		};
		const exit = () => {
			revoking.pop();
		};
		return {
			Program() {
				revoking.length = 0;
			},
			ArrowFunctionExpression: enter,
			"ArrowFunctionExpression:exit": exit,
			FunctionDeclaration: enter,
			"FunctionDeclaration:exit": exit,
			FunctionExpression: enter,
			"FunctionExpression:exit": exit,
			BlockStatement(node) {
				if (revoking.length === 0) return;
				const anyAwait = inRevocation();
				const text = (part: ESTree.Node) => context.sourceCode.getText(part);
				node.body.forEach((statement, index) => {
					if (!clearsHandle(statement)) return;
					const handle = text(clearedTarget(statement));
					const earlier = node.body.slice(0, index);
					const readBefore = earlier.some((statement) =>
						readsHandle(statement, handle, text),
					);
					const copies = copiesOf(earlier, handle, text);
					const usesHandle = (later: ESTree.Node) =>
						(anyAwait && readBefore) ||
						readsHandle(later, handle, text) ||
						copies.some((copy) => readsHandle(later, copy, text));
					if (
						node.body
							.slice(index + 1)
							.some((later) => awaitsRevocation(later, anyAwait, usesHandle))
					)
						context.report({ node: statement, messageId: "beforeRevoke" });
				});
			},
			TryStatement(node) {
				if (revoking.length === 0 || !node.finalizer) return;
				const text = (part: ESTree.Node) => context.sourceCode.getText(part);
				const earlier =
					node.parent?.type === "BlockStatement"
						? node.parent.body.slice(0, node.parent.body.indexOf(node))
						: [];
				for (const statement of node.finalizer.body) {
					if (!clearsHandle(statement)) continue;
					const handle = text(clearedTarget(statement));
					const copies = copiesOf(
						[...earlier, ...node.block.body],
						handle,
						text,
					);
					const usesHandle = (argument: ESTree.Node) =>
						readsHandle(argument, handle, text) ||
						copies.some((copy) => readsHandle(argument, copy, text));
					if (awaitsRevocation(node.block, inRevocation(), usesHandle))
						context.report({ node: statement, messageId: "inFinally" });
				}
			},
		};
	},
});
