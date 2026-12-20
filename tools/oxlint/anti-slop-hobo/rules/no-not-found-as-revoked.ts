import type { ESTree } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";

export type FunctionNode =
	| ESTree.ArrowFunctionExpression
	| ESTree.FunctionDeclaration
	| ESTree.FunctionExpression;

const NOT_FOUND_STATUSES = new Set([404, 410]);
const NOT_FOUND_TEXT = /not[\s_-]?found/i;
const REVOKE_VERB =
	/revoke|signout|logout|expire|deregister|unregister|invalidate/;
const REMOVE_VERB = /cancel|delete|drop|destroy|remove|stop|terminate/;
const SECURITY_NOUN =
	/token|session|credential|grant|runner|claim|secret|key|authority|access|lease|instance|sandbox|identity|login/;
const FAIL_CLOSED_CALLEES = new Set(["revocationUnknown"]);

export function namesRevocation(name: string): boolean {
	const lower = name.toLowerCase();
	return (
		REVOKE_VERB.test(lower) ||
		(REMOVE_VERB.test(lower) && SECURITY_NOUN.test(lower))
	);
}

function keyName(key: ESTree.Node, computed: boolean): string | undefined {
	if (computed) return undefined;
	if (key.type === "Identifier") return key.name;
	if (key.type === "Literal") return String(key.value);
	return undefined;
}

export function functionName(node: FunctionNode): string | undefined {
	if (node.type === "FunctionDeclaration" && node.id) return node.id.name;
	if (node.type === "FunctionExpression" && node.id) return node.id.name;
	const parent = node.parent;
	if (parent === undefined || parent === null) return undefined;
	if (parent.type === "VariableDeclarator" && parent.id.type === "Identifier")
		return parent.id.name;
	if (
		parent.type === "Property" ||
		parent.type === "MethodDefinition" ||
		parent.type === "PropertyDefinition"
	)
		return keyName(parent.key, parent.computed);
	if (
		parent.type === "AssignmentExpression" &&
		parent.left.type === "MemberExpression"
	)
		return keyName(parent.left.property, parent.left.computed);
	return undefined;
}

export function calleeName(callee: ESTree.Node): string | undefined {
	if (callee.type === "Identifier") return callee.name;
	if (callee.type === "MemberExpression")
		return keyName(callee.property, callee.computed);
	return undefined;
}

function isNotFoundLiteral(node: ESTree.Node): boolean {
	if (node.type !== "Literal") return false;
	if (Number.isInteger(node.value))
		return NOT_FOUND_STATUSES.has(Number(node.value));
	return NOT_FOUND_TEXT.test(String(node.value));
}

type Comparison = "equal" | "unequal";

function notFoundComparisons(
	node: ESTree.Node,
	found: Comparison[],
	negated = false,
): void {
	if (node.type === "LogicalExpression") {
		notFoundComparisons(node.left, found, negated);
		notFoundComparisons(node.right, found, negated);
	} else if (node.type === "UnaryExpression" && node.operator === "!") {
		notFoundComparisons(node.argument, found, !negated);
	} else if (node.type === "BinaryExpression") {
		if (!isNotFoundLiteral(node.left) && !isNotFoundLiteral(node.right)) return;
		if (node.operator === "===" || node.operator === "==")
			found.push(negated ? "unequal" : "equal");
		if (node.operator === "!==" || node.operator === "!=")
			found.push(negated ? "equal" : "unequal");
	}
}

function failsClosed(branch: ESTree.Node | null | undefined): boolean {
	if (branch === null || branch === undefined) return false;
	if (branch.type === "ThrowStatement") return true;
	if (branch.type === "BlockStatement") return failsClosed(branch.body.at(-1));
	if (branch.type === "ReturnStatement") return failsClosed(branch.argument);
	if (branch.type === "CallExpression") {
		const name = calleeName(branch.callee);
		return name !== undefined && FAIL_CLOSED_CALLEES.has(name);
	}
	return false;
}

function enclosingTryBlocks(node: ESTree.Node): ESTree.TryStatement[] {
	const blocks: ESTree.TryStatement[] = [];
	let child: ESTree.Node = node;
	let parent = node.parent;
	while (parent !== undefined && parent !== null) {
		if (parent.type === "TryStatement" && parent.block === child)
			blocks.push(parent);
		child = parent;
		parent = parent.parent;
	}
	return blocks;
}

function isSwallowingHandler(handler: ESTree.Node | undefined): boolean {
	if (handler === undefined) return false;
	if (
		handler.type !== "ArrowFunctionExpression" &&
		handler.type !== "FunctionExpression"
	)
		return false;
	const body = handler.body;
	if (body.type === "BlockStatement")
		return !body.body.some((statement) => statement.type === "ThrowStatement");
	if (body.type === "Identifier") return body.name === "undefined";
	return body.type === "Literal" && body.value === null;
}

export const noNotFoundAsRevokedRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow treating a 404, 410 or not-found answer, or a swallowed error, as success in a revoke, cancel, sign-out or credential delete path.",
		},
		messages: {
			notFound:
				"A not-found answer does not prove access ended: the route, the id or the credential may be wrong. Return `revocationUnknown(...)` from `@hobo/core/revocation` or throw; return `alreadyGone(id, evidence)` only when the provider answered for its own issued id with a record in a terminal state.",
			successSet:
				"This success set includes 404 or 410. List only the provider's documented success statuses with `revocationFromStatus(id, status, [...])` from `@hobo/core/revocation`.",
			swallowed:
				"A revoke whose failure is swallowed reports success while access may stay live. Return the `RevocationOutcome` and let the caller fail closed with `requireAccessEnded`.",
		},
	},
	createOnce(context) {
		const revoking: boolean[] = [];
		const revokingTries = new Set<ESTree.TryStatement>();
		const inRevocation = () => revoking.at(-1) === true;
		const enter = (node: FunctionNode) => {
			const name = functionName(node);
			revoking.push(
				inRevocation() || (name !== undefined && namesRevocation(name)),
			);
		};
		const exit = () => {
			revoking.pop();
		};
		const checkBranches = (
			node: ESTree.IfStatement | ESTree.ConditionalExpression,
		) => {
			if (!inRevocation()) return;
			const comparisons: Comparison[] = [];
			notFoundComparisons(node.test, comparisons);
			const failOpen = comparisons.some((comparison) =>
				comparison === "equal"
					? !failsClosed(node.consequent)
					: !failsClosed(node.alternate),
			);
			if (failOpen) context.report({ node: node.test, messageId: "notFound" });
		};

		return {
			Program() {
				revoking.length = 0;
				revokingTries.clear();
			},
			ArrowFunctionExpression: enter,
			"ArrowFunctionExpression:exit": exit,
			FunctionDeclaration: enter,
			"FunctionDeclaration:exit": exit,
			FunctionExpression: enter,
			"FunctionExpression:exit": exit,
			IfStatement: checkBranches,
			ConditionalExpression: checkBranches,
			ArrayExpression(node) {
				if (!inRevocation()) return;
				const statuses = node.elements.flatMap((element) =>
					element?.type === "Literal" && Number.isInteger(element.value)
						? [Number(element.value)]
						: [],
				);
				const succeeds = statuses.some(
					(status) => status >= 200 && status < 300,
				);
				const notFound = statuses.some((status) =>
					NOT_FOUND_STATUSES.has(status),
				);
				if (succeeds && notFound)
					context.report({ node, messageId: "successSet" });
			},
			CallExpression(node) {
				const callee = node.callee;
				if (namesRevocation(calleeName(callee) ?? ""))
					for (const attempt of enclosingTryBlocks(node))
						revokingTries.add(attempt);
				if (
					callee.type !== "MemberExpression" ||
					keyName(callee.property, callee.computed) !== "catch" ||
					!isSwallowingHandler(node.arguments[0])
				)
					return;
				const target = callee.object;
				if (
					target.type === "CallExpression" &&
					namesRevocation(calleeName(target.callee) ?? "")
				)
					context.report({ node: callee.property, messageId: "swallowed" });
			},
			CatchClause(node) {
				const attempt = node.parent;
				if (
					node.body.body.length === 0 &&
					attempt?.type === "TryStatement" &&
					revokingTries.has(attempt)
				)
					context.report({ node, messageId: "swallowed" });
			},
		};
	},
});
