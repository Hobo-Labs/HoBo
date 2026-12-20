import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";

import {
	calleeName,
	resolveVariable,
	unwrapExpression,
} from "../shared/expressions.ts";

const ENTRY_BUILDERS: ReadonlySet<string> = new Set(["map", "flatMap"]);

function rootIdentifier(
	expression: ESTree.Expression,
): ESTree.IdentifierReference | null {
	let current = unwrapExpression(expression);
	while (true) {
		if (current.type === "Identifier") return current;
		if (current.type === "MemberExpression")
			current = unwrapExpression(current.object);
		else if (current.type === "CallExpression")
			current = unwrapExpression(current.callee);
		else return null;
	}
}

const MAP_TYPES: ReadonlySet<string> = new Set(["Map", "ReadonlyMap"]);

function parameterDefinition(
	sourceCode: SourceCode,
	identifier: ESTree.IdentifierReference,
) {
	const variable = resolveVariable(sourceCode, identifier);
	return variable?.defs.find((definition) => definition.type === "Parameter");
}

function isParameter(
	sourceCode: SourceCode,
	identifier: ESTree.IdentifierReference,
): boolean {
	return parameterDefinition(sourceCode, identifier) !== undefined;
}

function isEntryListParameter(
	sourceCode: SourceCode,
	identifier: ESTree.IdentifierReference,
): boolean {
	const definition = parameterDefinition(sourceCode, identifier);
	if (definition === undefined || definition.name.type !== "Identifier")
		return false;
	const annotation = definition.name.typeAnnotation?.typeAnnotation;
	if (annotation === undefined) return false;
	if (annotation.type === "TSArrayType" || annotation.type === "TSTupleType")
		return true;
	if (annotation.type === "TSTypeOperator")
		return annotation.typeAnnotation?.type === "TSArrayType";
	return (
		annotation.type === "TSTypeReference" &&
		annotation.typeName.type === "Identifier" &&
		!MAP_TYPES.has(annotation.typeName.name)
	);
}

function entriesFromInput(
	sourceCode: SourceCode,
	argument: ESTree.Expression,
): boolean {
	const value = unwrapExpression(argument);
	if (value.type === "Identifier")
		return isEntryListParameter(sourceCode, value);
	if (value.type !== "CallExpression") return false;
	const name = calleeName(value);
	const callee = unwrapExpression(value.callee);
	if (
		name === null ||
		!ENTRY_BUILDERS.has(name) ||
		callee.type !== "MemberExpression"
	)
		return false;
	const root = rootIdentifier(callee.object);
	return root !== null && isParameter(sourceCode, root);
}

export const noUncheckedMapEntriesRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow building a Map from input entries, which silently keeps the last of two entries with one key.",
		},
		messages: {
			unchecked:
				"`new Map(entries)` keeps the last of two entries with one key. Build it with `collectUnique` from `@hobo/core/collect-unique` and decide whether an identical duplicate is allowed and how a conflict is refused.",
		},
	},
	createOnce(context) {
		return {
			NewExpression(node) {
				const callee = unwrapExpression(node.callee);
				if (callee.type !== "Identifier" || callee.name !== "Map") return;
				if (!context.sourceCode.isGlobalReference(callee)) return;
				const [argument] = node.arguments;
				if (argument === undefined || argument.type === "SpreadElement") return;
				if (entriesFromInput(context.sourceCode, argument))
					context.report({ node, messageId: "unchecked" });
			},
		};
	},
});
