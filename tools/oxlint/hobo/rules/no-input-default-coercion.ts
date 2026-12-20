import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";

import {
	calleeName,
	propertyName,
	resolveVariable,
	unwrapExpression,
} from "../shared/expressions.ts";

const FLAG_CONTAINERS: ReadonlySet<string> = new Set([
	"flags",
	"argv",
	"cliFlags",
	"parsedArgs",
]);
const TEXT_NORMALIZERS: ReadonlySet<string> = new Set([
	"trim",
	"trimStart",
	"trimEnd",
	"toLowerCase",
	"toUpperCase",
]);
const NUMERIC_CONVERSIONS: ReadonlySet<string> = new Set([
	"Number",
	"parseInt",
	"parseFloat",
]);
const PARSE_CALL = /^(?:Number|parse[A-Z]\w*|parseInt|parseFloat)$/u;

function isLiteralDefault(expression: ESTree.Expression): boolean {
	const value = unwrapExpression(expression);
	if (value.type === "Literal") return true;
	if (value.type === "TemplateLiteral") return value.expressions.length === 0;
	return (
		value.type === "UnaryExpression" &&
		value.operator === "-" &&
		unwrapExpression(value.argument).type === "Literal"
	);
}

function isProcessEnv(expression: ESTree.Expression): boolean {
	const value = unwrapExpression(expression);
	if (value.type === "MemberExpression") {
		const object = unwrapExpression(value.object);
		if (propertyName(value) !== "env") return false;
		if (object.type === "Identifier" && object.name === "process") return true;
		return object.type === "MetaProperty";
	}
	return value.type === "Identifier" && value.name === "env";
}

function isEnvironmentRead(expression: ESTree.Expression): boolean {
	const value = unwrapExpression(expression);
	if (value.type === "MemberExpression") return isProcessEnv(value.object);
	if (value.type !== "CallExpression") return false;
	const callee = unwrapExpression(value.callee);
	if (callee.type !== "MemberExpression") return false;
	const name = propertyName(callee);
	if (name !== null && TEXT_NORMALIZERS.has(name))
		return isInputRead(callee.object);
	return name === "get" && isProcessEnv(callee.object);
}

function isFlagRead(expression: ESTree.Expression): boolean {
	const value = unwrapExpression(expression);
	if (value.type !== "MemberExpression") return false;
	const object = unwrapExpression(value.object);
	if (object.type === "Identifier") return FLAG_CONTAINERS.has(object.name);
	return object.type === "MemberExpression" && propertyName(object) === "flags";
}

function isInputRead(expression: ESTree.Expression): boolean {
	return isEnvironmentRead(expression) || isFlagRead(expression);
}

function isParsedInput(
	sourceCode: SourceCode,
	expression: ESTree.Expression,
): boolean {
	const value = unwrapExpression(expression);
	if (value.type === "Identifier") {
		const variable = resolveVariable(sourceCode, value);
		const definition =
			variable?.defs.length === 1 ? variable.defs[0] : undefined;
		if (
			definition?.type !== "Variable" ||
			definition.node.type !== "VariableDeclarator"
		)
			return false;
		const init = definition.node.init;
		return (
			init !== null && init !== undefined && isParsedInput(sourceCode, init)
		);
	}
	if (value.type !== "CallExpression") return false;
	const name = calleeName(value);
	if (name === null || !PARSE_CALL.test(name)) return false;
	return value.arguments.some(
		(argument) => argument.type !== "SpreadElement" && isInputRead(argument),
	);
}

function isNumericConversion(expression: ESTree.Expression): boolean {
	const value = unwrapExpression(expression);
	if (value.type !== "CallExpression") return false;
	const name = calleeName(value);
	return name !== null && NUMERIC_CONVERSIONS.has(name);
}

export const noInputDefaultCoercionRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow a literal fallback that also replaces an invalid environment variable, flag or parsed value.",
		},
		messages: {
			coercion:
				"`{{operator}} <literal>` gives an invalid {{source}} the default. Read it with `readInput` or `readEnvironment` from `@hobo/core/input` and a generated CUE check, then `inputOrDefault`, so only a missing value takes the default and an invalid one is refused.",
		},
	},
	createOnce(context) {
		return {
			LogicalExpression(node) {
				if (node.operator !== "||" && node.operator !== "??") return;
				if (!isLiteralDefault(node.right)) return;
				const left = node.left;
				const source =
					node.operator === "||" && isInputRead(left)
						? "input value"
						: node.operator === "||" && isNumericConversion(left)
							? "number"
							: isParsedInput(context.sourceCode, left)
								? "parsed input"
								: null;
				if (source === null) return;
				context.report({
					node,
					messageId: "coercion",
					data: { operator: node.operator, source },
				});
			},
		};
	},
});
