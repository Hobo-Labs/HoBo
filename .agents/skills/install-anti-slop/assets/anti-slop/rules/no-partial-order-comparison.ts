import { defineRule } from "@oxlint/plugins";

import {
	calleeMember,
	expressionName,
	nameWords,
	namesNumericUnit,
	unwrapExpression,
	ValueKinds,
	type ValueKind,
} from "../shared/value-kinds.ts";

import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";

type FunctionNode = ESTree.ArrowFunctionExpression | ESTree.Function;

const SORT_METHODS = new Set(["sort", "toSorted"]);
const RELATIONAL_OPERATORS = new Set(["<", ">", "<=", ">="]);
const ORDERED_WORDS = new Set([
	"at",
	"deadline",
	"deadlines",
	"due",
	"semver",
	"seq",
	"sequence",
	"time",
	"timestamp",
	"version",
	"versions",
]);
const NUMERIC_ORDER_KINDS: ReadonlySet<ValueKind> = new Set(["number", "date"]);
const NON_TEXT_ELEMENT_KINDS: ReadonlySet<ValueKind> = new Set(["number", "date", "record", "boolean"]);

function orderedName(expression: ESTree.Expression): string | null {
	const name = expressionName(expression);
	if (name === null || namesNumericUnit(name)) return null;
	return nameWords(name).some((word) => ORDERED_WORDS.has(word)) ? name : null;
}

function hasNumericUnitName(expression: ESTree.Expression): boolean {
	const name = expressionName(expression);
	return name !== null && namesNumericUnit(name);
}

function resolveFunction(sourceCode: SourceCode, argument: ESTree.Expression): FunctionNode | null {
	const node = unwrapExpression(argument);
	if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") return node;
	if (node.type !== "Identifier") return null;
	let scope: Scope | null = sourceCode.getScope(node);
	let variable: Variable | undefined;
	while (scope !== null && variable === undefined) {
		variable = scope.set.get(node.name);
		scope = scope.upper;
	}
	if (variable === undefined || variable.defs.length !== 1) return null;
	const [definition] = variable.defs;
	if (definition?.node.type === "FunctionDeclaration") return definition.node;
	if (definition?.node.type !== "VariableDeclarator" || !definition.node.init) return null;
	const value = unwrapExpression(definition.node.init);
	return value.type === "ArrowFunctionExpression" || value.type === "FunctionExpression" ? value : null;
}

function isComparatorName(name: string): boolean {
	return /^compare(?:[A-Z0-9_]|$)/u.test(name);
}

export const noPartialOrderComparisonRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow comparisons that are not total orders: default sorts of non-string arrays, `<`/`>`/`localeCompare` on version, time, sequence, due or deadline values, and boolean comparators.",
		},
		messages: {
			defaultSort:
				"`.{{method}}()` without a comparator orders these {{kind}} values by their string form. Pass the element type's exported `compare`.",
			orderedRelation:
				"`{{name}}` is an ordered domain value and `{{operator}}` may compare its text, not its order. Parse it into its branded type and use that type's exported `compare`.",
			orderedLocaleCompare:
				"`{{name}}` is an ordered domain value and `localeCompare` orders its text, not its value. Use its type's exported `compare`.",
			booleanComparator:
				"A comparator must return a negative number, zero or a positive number; a boolean is not a total order. Return the element type's `compare` result.",
		},
	},
	createOnce(context) {
		let kinds: ValueKinds | null = null;
		const facts = (): ValueKinds => {
			kinds ??= new ValueKinds(context.sourceCode);
			return kinds;
		};
		const checkNamedComparator = (fn: FunctionNode, name: string): void => {
			if (!isComparatorName(name) || fn.params.length !== 2) return;
			if (facts().returnKind(fn) === "boolean") context.report({ node: fn, messageId: "booleanComparator" });
		};
		return {
			before() {
				kinds = null;
			},
			CallExpression(node) {
				const member = calleeMember(node);
				if (member === null) return;
				if (SORT_METHODS.has(member.name)) {
					const [comparator] = node.arguments;
					if (comparator === undefined) {
						const kind = facts().elementKind(member.object);
						if (NON_TEXT_ELEMENT_KINDS.has(kind)) {
							context.report({ node, messageId: "defaultSort", data: { method: member.name, kind } });
						}
						return;
					}
					if (comparator.type === "SpreadElement") return;
					const fn = resolveFunction(context.sourceCode, comparator);
					if (fn !== null && facts().returnKind(fn) === "boolean") {
						context.report({ node: comparator, messageId: "booleanComparator" });
					}
					return;
				}
				if (member.name === "localeCompare") {
					const [other] = node.arguments;
					const name =
						orderedName(member.object) ??
						(other !== undefined && other.type !== "SpreadElement" ? orderedName(other) : null);
					if (name !== null) context.report({ node, messageId: "orderedLocaleCompare", data: { name } });
				}
			},
			BinaryExpression(node) {
				if (!RELATIONAL_OPERATORS.has(node.operator)) return;
				const name = orderedName(node.left) ?? orderedName(node.right);
				if (name === null) return;
				if (hasNumericUnitName(node.left) || hasNumericUnitName(node.right)) return;
				if (NUMERIC_ORDER_KINDS.has(facts().kind(node.left)) || NUMERIC_ORDER_KINDS.has(facts().kind(node.right))) {
					return;
				}
				context.report({ node, messageId: "orderedRelation", data: { name, operator: node.operator } });
			},
			FunctionDeclaration(node) {
				if (node.id) checkNamedComparator(node, node.id.name);
			},
			VariableDeclarator(node) {
				if (node.id.type !== "Identifier" || !node.init) return;
				const value = unwrapExpression(node.init);
				if (value.type === "ArrowFunctionExpression" || value.type === "FunctionExpression") {
					checkNamedComparator(value, node.id.name);
				}
			},
		};
	},
});
