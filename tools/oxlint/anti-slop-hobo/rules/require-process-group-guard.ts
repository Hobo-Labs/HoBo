import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";

const SMALLEST_SAFE_PID = new Set([1, 2]);
const ORDERING = new Set(["<", "<=", ">", ">="]);
const LEADER_PID_BRAND = "GroupLeaderPid";

type Expression = ESTree.Expression | ESTree.SpreadElement | ESTree.Node;

function unwrap(node: Expression): Expression {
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

function isKill(callee: Expression): boolean {
	const target = unwrap(callee);
	if (target.type === "Identifier") return target.name === "kill";
	if (target.type !== "MemberExpression" || target.computed) return false;
	const owner = unwrap(target.object);
	return (
		owner.type === "Identifier" &&
		owner.name === "process" &&
		target.property.type === "Identifier" &&
		target.property.name === "kill"
	);
}

function isChildPid(node: Expression): boolean {
	const value = unwrap(node);
	return (
		value.type === "MemberExpression" &&
		!value.computed &&
		value.property.type === "Identifier" &&
		value.property.name === "pid"
	);
}

function assignedValues(variable: Variable): Expression[] | null {
	const values: Expression[] = [];
	for (const definition of variable.defs) {
		if (
			definition.type !== "Variable" ||
			definition.node.type !== "VariableDeclarator"
		)
			return null;
		if (definition.node.init) values.push(definition.node.init);
		else if (definition.parent?.kind !== "let") return null;
	}
	for (const reference of variable.references)
		if (reference.isWrite() && !reference.init) {
			if (!reference.writeExpr) return null;
			values.push(reference.writeExpr);
		}
	return values;
}

function holdsChildPid(sourceCode: SourceCode, node: Expression): boolean {
	const value = unwrap(node);
	if (isChildPid(value)) return true;
	if (value.type !== "Identifier") return false;
	const variable = resolveVariable(sourceCode, value);
	if (variable === null) return false;
	const values = assignedValues(variable);
	return (
		values !== null &&
		values.length > 0 &&
		values.every((assigned) => isChildPid(assigned))
	);
}

function enclosingFunction(node: ESTree.Node): ESTree.Node | null {
	let current: ESTree.Node | null = node.parent ?? null;
	while (current !== null) {
		if (
			current.type === "FunctionDeclaration" ||
			current.type === "FunctionExpression" ||
			current.type === "ArrowFunctionExpression"
		)
			return current;
		current = current.parent ?? null;
	}
	return null;
}

function isSmallestSafePid(node: Expression): boolean {
	const value = unwrap(node);
	return (
		value.type === "Literal" &&
		Object.prototype.toString.call(value.value) === "[object Number]" &&
		SMALLEST_SAFE_PID.has(Number(value.value))
	);
}

function refersTo(
	sourceCode: SourceCode,
	node: Expression,
	variable: Variable,
): boolean {
	const value = unwrap(node);
	return (
		value.type === "Identifier" &&
		resolveVariable(sourceCode, value) === variable
	);
}

function visit(node: ESTree.Node, found: (node: ESTree.Node) => boolean) {
	const pending: ESTree.Node[] = [node];
	while (pending.length > 0) {
		const current = pending.pop();
		if (current === undefined) continue;
		if (found(current)) return true;
		for (const [key, child] of Object.entries(current)) {
			if (key === "parent") continue;
			for (const item of Array.isArray(child) ? child : [child])
				if (
					item !== null &&
					Object.prototype.toString.call(item) === "[object Object]" &&
					"type" in item
				)
					pending.push(item);
		}
	}
	return false;
}

function checkedBefore(
	sourceCode: SourceCode,
	call: ESTree.CallExpression,
	identifier: ESTree.IdentifierReference,
): boolean {
	const variable = resolveVariable(sourceCode, identifier);
	const owner = enclosingFunction(call);
	if (variable === null || owner === null) return false;
	return visit(
		owner,
		(node) =>
			node.type === "BinaryExpression" &&
			node.range[0] < call.range[0] &&
			ORDERING.has(node.operator) &&
			((refersTo(sourceCode, node.left, variable) &&
				isSmallestSafePid(node.right)) ||
				(refersTo(sourceCode, node.right, variable) &&
					isSmallestSafePid(node.left))),
	);
}

function typedAsLeaderPid(
	sourceCode: SourceCode,
	identifier: ESTree.IdentifierReference,
): boolean {
	const variable = resolveVariable(sourceCode, identifier);
	if (variable === null || variable.defs.length === 0) return false;
	return variable.defs.every((definition) => {
		const name = definition.name;
		const annotation =
			"typeAnnotation" in name ? name.typeAnnotation?.typeAnnotation : null;
		return annotation != null && namesLeaderPid(annotation);
	});
}

function namesLeaderPid(annotation: ESTree.TSType): boolean {
	if (annotation.type === "TSUnionType")
		return (
			annotation.types.some(namesLeaderPid) &&
			annotation.types.every(
				(member) =>
					member.type === "TSUndefinedKeyword" ||
					member.type === "TSNullKeyword" ||
					namesLeaderPid(member),
			)
		);
	return (
		annotation.type === "TSTypeReference" &&
		annotation.typeName.type === "Identifier" &&
		annotation.typeName.name === LEADER_PID_BRAND
	);
}

function guardedGroup(
	sourceCode: SourceCode,
	call: ESTree.CallExpression,
	operand: Expression,
): boolean {
	if (holdsChildPid(sourceCode, operand)) return true;
	const value = unwrap(operand);
	return (
		value.type === "Identifier" &&
		(typedAsLeaderPid(sourceCode, value) ||
			checkedBefore(sourceCode, call, value))
	);
}

function isZero(node: Expression): boolean {
	const value = unwrap(node);
	return value.type === "Literal" && value.value === 0;
}

export const requireProcessGroupGuardRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Require a process-group kill to target a spawned child's pid or a pid checked to be at least 2, so a missing or unparsed pid cannot signal the caller's own group.",
		},
		messages: {
			unguarded:
				"This kill signals process group `-pid` with a pid that is neither a spawned child's `.pid`, a `GroupLeaderPid`, nor checked to be at least 2 in this function. A pid that is 0 (an empty or unparsed read, `?? 0`) signals the caller's own process group, and -1 signals every process it may. Check `pid < 2` and refuse it before the kill.",
			ownGroup:
				"`kill(0)` signals the caller's own process group. Name the child's group with its `.pid` instead.",
		},
	},
	create(context) {
		const sourceCode = context.sourceCode;
		return {
			CallExpression(node) {
				if (!isKill(node.callee)) return;
				const target = node.arguments[0];
				if (target === undefined) return;
				if (isZero(target)) {
					context.report({ node, messageId: "ownGroup" });
					return;
				}
				const value = unwrap(target);
				if (value.type !== "UnaryExpression" || value.operator !== "-") return;
				if (!guardedGroup(sourceCode, node, value.argument))
					context.report({ node, messageId: "unguarded" });
			},
		};
	},
});
