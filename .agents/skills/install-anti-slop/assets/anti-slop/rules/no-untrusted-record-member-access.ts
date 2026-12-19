import { defineRule } from "@oxlint/plugins";

import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";

const UNTRUSTED_RECORD_NAMES: ReadonlySet<string> = new Set([
	"JsonBag",
	"JsonObject",
	"MutableJsonObject",
	"UntrustedRecord",
]);
const TRANSPARENT_WRAPPERS: ReadonlySet<string> = new Set(["NonNullable", "Partial", "Readonly"]);
const JSON_VALUE_NAMES: ReadonlySet<string> = new Set(["JsonValue", "UntrustedValue"]);
const OBJECT_PROTOTYPE_KEYS: ReadonlySet<string> = new Set(
	Object.getOwnPropertyNames(Object.prototype),
);

function typeName(type: ESTree.TSTypeReference): string | null {
	return type.typeName.type === "Identifier" ? type.typeName.name : null;
}

function mentionsJsonValue(type: ESTree.TSType): boolean {
	if (type.type === "TSUnionType") return type.types.some(mentionsJsonValue);
	if (type.type !== "TSTypeReference") return false;
	const name = typeName(type);
	return name !== null && JSON_VALUE_NAMES.has(name);
}

function isStringKeyword(type: ESTree.TSType | undefined): boolean {
	return type?.type === "TSStringKeyword";
}

function isJsonIndexSignatureLiteral(type: ESTree.TSTypeLiteral): boolean {
	if (type.members.length !== 1) return false;
	const [member] = type.members;
	if (member?.type !== "TSIndexSignature" || member.typeAnnotation === null) return false;
	const [parameter] = member.parameters;
	return (
		isStringKeyword(parameter?.typeAnnotation?.typeAnnotation) &&
		mentionsJsonValue(member.typeAnnotation.typeAnnotation)
	);
}

function isUntrustedRecordType(type: ESTree.TSType | null | undefined): boolean {
	if (type === null || type === undefined) return false;
	if (type.type === "TSUnionType") return type.types.some(isUntrustedRecordType);
	if (type.type === "TSParenthesizedType") return isUntrustedRecordType(type.typeAnnotation);
	if (type.type === "TSTypeOperator")
		return type.operator === "readonly" && isUntrustedRecordType(type.typeAnnotation);
	if (type.type === "TSTypeLiteral") return isJsonIndexSignatureLiteral(type);
	if (type.type !== "TSTypeReference") return false;
	const name = typeName(type);
	if (name === null) return false;
	if (UNTRUSTED_RECORD_NAMES.has(name)) return true;
	const parameters = type.typeArguments?.params ?? [];
	if (TRANSPARENT_WRAPPERS.has(name)) return isUntrustedRecordType(parameters[0]);
	return (
		name === "Record" &&
		isStringKeyword(parameters[0]) &&
		parameters[1] !== undefined &&
		mentionsJsonValue(parameters[1])
	);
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

const PARSER_FUNCTIONS: ReadonlySet<string> = new Set([
	"asJsonObject",
	"cloneAsJson",
	"parseJsonObject",
	"parseJsonValue",
	"parseYaml",
]);
const PARSER_NAMESPACES: ReadonlySet<string> = new Set(["JSON", "YAML", "yaml"]);
const PARSER_NAMESPACE_METHODS: ReadonlySet<string> = new Set(["load", "parse"]);

type Provenance = "json-record" | "untrusted";

function unwrap(expression: ESTree.Expression): ESTree.Expression {
	let current = expression;
	while (
		current.type === "ParenthesizedExpression" ||
		current.type === "TSNonNullExpression" ||
		current.type === "AwaitExpression"
	)
		current = current.type === "AwaitExpression" ? current.argument : current.expression;
	return current;
}

function isParserCall(expression: ESTree.Expression): boolean {
	const call = unwrap(expression);
	if (call.type !== "CallExpression") return false;
	const callee = call.callee;
	if (callee.type === "Identifier") return PARSER_FUNCTIONS.has(callee.name);
	if (callee.type !== "MemberExpression" || callee.computed || callee.property.type !== "Identifier")
		return false;
	if (callee.property.name === "json" && call.arguments.length === 0) return true;
	return (
		callee.object.type === "Identifier" &&
		PARSER_NAMESPACES.has(callee.object.name) &&
		PARSER_NAMESPACE_METHODS.has(callee.property.name)
	);
}

function isNullPrototypeCreation(expression: ESTree.Expression): boolean {
	const call = unwrap(expression);
	if (call.type !== "CallExpression" || call.arguments.length !== 1) return false;
	const [argument] = call.arguments;
	const callee = call.callee;
	return (
		argument?.type === "Literal" &&
		argument.value === null &&
		callee.type === "MemberExpression" &&
		!callee.computed &&
		callee.object.type === "Identifier" &&
		callee.object.name === "Object" &&
		callee.property.type === "Identifier" &&
		callee.property.name === "create"
	);
}

function declaredAnnotation(identifier: ESTree.Node): ESTree.TSType | null {
	if (!("typeAnnotation" in identifier)) return null;
	const annotation = identifier.typeAnnotation;
	if (annotation === null || annotation === undefined || annotation.type !== "TSTypeAnnotation")
		return null;
	return annotation.typeAnnotation;
}

function isUntrustedBrand(type: ESTree.TSType | null | undefined): boolean {
	if (type === null || type === undefined) return false;
	if (type.type === "TSUnionType") return type.types.some(isUntrustedBrand);
	return type.type === "TSTypeReference" && typeName(type) === "UntrustedRecord";
}

function assertionProvenance(expression: ESTree.Expression): Provenance | null {
	const target = unwrap(expression);
	if (
		target.type !== "TSAsExpression" &&
		target.type !== "TSSatisfiesExpression" &&
		target.type !== "TSTypeAssertion"
	)
		return null;
	if (isNullPrototypeCreation(target.expression)) return null;
	if (isParserCall(target.expression)) return "untrusted";
	if (isUntrustedBrand(target.typeAnnotation)) return "untrusted";
	return isUntrustedRecordType(target.typeAnnotation) ? "json-record" : null;
}

function definitionProvenance(variable: Variable): Provenance | null {
	let found: Provenance | null = null;
	for (const definition of variable.defs) {
		const name = definition.name;
		const annotation =
			declaredAnnotation(name) ??
			(name.parent?.type === "AssignmentPattern" ? declaredAnnotation(name.parent) : null);
		const init =
			definition.type === "Variable" &&
			definition.node.type === "VariableDeclarator" &&
			definition.node.id === name
				? definition.node.init
				: null;
		if (init !== null && isNullPrototypeCreation(init)) return null;
		if (isUntrustedBrand(annotation)) return "untrusted";
		if (init !== null && isParserCall(init)) return "untrusted";
		const asserted = init === null ? null : assertionProvenance(init);
		if (asserted === "untrusted") return "untrusted";
		if (asserted === "json-record" || isUntrustedRecordType(annotation)) found = "json-record";
	}
	return found;
}

function recordProvenance(sourceCode: SourceCode, expression: ESTree.Expression): Provenance | null {
	const target = unwrap(expression);
	if (isParserCall(target)) return "untrusted";
	const asserted = assertionProvenance(target);
	if (asserted !== null) return asserted;
	if (target.type !== "Identifier") return null;
	const variable = resolveVariable(sourceCode, target);
	return variable === null ? null : definitionProvenance(variable);
}

function isHasOwnGuard(sourceCode: SourceCode, test: ESTree.Node, member: ESTree.MemberExpression): boolean {
	const objectText = sourceCode.getText(member.object);
	const keyText = sourceCode.getText(member.property);
	const pending: ESTree.Node[] = [test];
	while (pending.length > 0) {
		const node = pending.pop();
		if (node === undefined) continue;
		if (node.type === "LogicalExpression" && node.operator === "&&") {
			pending.push(node.left, node.right);
			continue;
		}
		if (node.type === "ParenthesizedExpression") {
			pending.push(node.expression);
			continue;
		}
		if (node.type !== "CallExpression" || node.arguments.length !== 2) continue;
		const callee = node.callee;
		const [object, key] = node.arguments;
		if (
			callee.type === "MemberExpression" &&
			!callee.computed &&
			callee.object.type === "Identifier" &&
			callee.object.name === "Object" &&
			callee.property.type === "Identifier" &&
			callee.property.name === "hasOwn" &&
			object !== undefined &&
			key !== undefined &&
			sourceCode.getText(object) === objectText &&
			sourceCode.getText(key) === keyText
		)
			return true;
	}
	return false;
}

function contains(outer: ESTree.Node, inner: ESTree.Node): boolean {
	return inner.range[0] >= outer.range[0] && inner.range[1] <= outer.range[1];
}

function isOwnPropertyGuarded(sourceCode: SourceCode, member: ESTree.MemberExpression): boolean {
	let child: ESTree.Node = member;
	let current: ESTree.Node | null = member.parent;
	while (current !== null && current.type !== "Program") {
		if (current.type === "ConditionalExpression" && contains(current.consequent, child)) {
			if (isHasOwnGuard(sourceCode, current.test, member)) return true;
		} else if (current.type === "LogicalExpression" && current.operator === "&&" && contains(current.right, child)) {
			if (isHasOwnGuard(sourceCode, current.left, member)) return true;
		} else if (current.type === "IfStatement" && contains(current.consequent, child)) {
			if (isHasOwnGuard(sourceCode, current.test, member)) return true;
		}
		if (
			current.type === "FunctionDeclaration" ||
			current.type === "FunctionExpression" ||
			current.type === "ArrowFunctionExpression"
		)
			return false;
		child = current;
		current = current.parent;
	}
	return false;
}

function isSafeLiteralKey(property: ESTree.Expression): boolean {
	if (property.type === "Literal")
		return typeof property.value === "number" || (typeof property.value === "string" && !OBJECT_PROTOTYPE_KEYS.has(property.value));
	if (property.type === "TemplateLiteral" && property.expressions.length === 0) {
		const cooked = property.quasis[0]?.value.cooked;
		return cooked !== undefined && cooked !== null && !OBJECT_PROTOTYPE_KEYS.has(cooked);
	}
	return false;
}

function isGlobalObjectAssign(sourceCode: SourceCode, callee: ESTree.Node): boolean {
	if (callee.type !== "MemberExpression" || callee.computed) return false;
	if (callee.object.type !== "Identifier" || callee.object.name !== "Object") return false;
	if (callee.property.type !== "Identifier" || callee.property.name !== "assign") return false;
	const variable = resolveVariable(sourceCode, callee.object);
	return variable === null || variable.defs.length === 0;
}

function isEmptyObjectLiteralBinding(sourceCode: SourceCode, identifier: ESTree.IdentifierReference): boolean {
	const variable = resolveVariable(sourceCode, identifier);
	if (variable === null || variable.defs.length !== 1) return false;
	const [definition] = variable.defs;
	if (definition === undefined || definition.type !== "Variable") return false;
	const declarator = definition.node;
	if (declarator.type !== "VariableDeclarator" || declarator.init === null) return false;
	const init = unwrap(declarator.init);
	return init.type === "ObjectExpression" && init.properties.length === 0;
}

function isIteratedEntryKey(sourceCode: SourceCode, identifier: ESTree.IdentifierReference): boolean {
	const variable = resolveVariable(sourceCode, identifier);
	if (variable === null || variable.defs.length !== 1) return false;
	const name = variable.defs[0]?.name;
	const pattern = name?.parent;
	if (pattern?.type !== "ArrayPattern" || pattern.elements[0] !== name) return false;
	const declarator = pattern.parent;
	if (declarator?.type !== "VariableDeclarator") return false;
	const declaration = declarator.parent;
	return declaration?.type === "VariableDeclaration" && declaration.parent?.type === "ForOfStatement" && declaration.parent.left === declaration;
}

export const noUntrustedRecordMemberAccessRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow `in`, computed member access, Object.assign and object spread on parsed or untrusted records, where keys such as __proto__, constructor and toString act as members instead of data.",
		},
		messages: {
			untrustedIn:
				"`in` also finds inherited members such as constructor and toString on this untrusted record. Use Object.hasOwn(record, key), or parse it into a Map with parseUntrustedRecord from @hobo/core/untrusted-record.",
			untrustedIndex:
				"A computed key on this untrusted record reads or writes inherited members such as __proto__ and constructor. Check Object.hasOwn(record, key) first, use a null-prototype record, or parse it into a Map with parseUntrustedRecord from @hobo/core/untrusted-record.",
			untrustedAssign:
				"Object.assign copies this untrusted record with [[Set]], so a __proto__ key rewrites the target's prototype. Build a null-prototype record or a Map with parseUntrustedRecord from @hobo/core/untrusted-record.",
			untrustedEntryKeyWrite:
				"Writing an iterated entry key into an object literal uses [[Set]], so a __proto__ key replaces the prototype instead of becoming data. Build the record with Object.fromEntries, or use a Map.",
			untrustedSpread:
				"Spreading this untrusted record into an object literal yields a prototype-bearing copy whose lookups see inherited members. Build a null-prototype record or a Map with parseUntrustedRecord from @hobo/core/untrusted-record.",
		},
	},
	createOnce(context) {
		const sourceCode = () => context.sourceCode;
		return {
			BinaryExpression(node) {
				if (node.operator !== "in") return;
				if (isSafeLiteralKey(node.left)) return;
				if (recordProvenance(sourceCode(), node.right) !== null)
					context.report({ node, messageId: "untrustedIn" });
			},
			MemberExpression(node) {
				if (!node.computed || node.object.type === "Super") return;
				if (isSafeLiteralKey(node.property)) return;
				if (recordProvenance(sourceCode(), node.object) === null) return;
				if (isOwnPropertyGuarded(sourceCode(), node)) return;
				context.report({ node, messageId: "untrustedIndex" });
			},
			CallExpression(node) {
				if (!isGlobalObjectAssign(sourceCode(), node.callee)) return;
				const [target] = node.arguments;
				if (target !== undefined && target.type !== "SpreadElement" && isNullPrototypeCreation(target)) return;
				for (const argument of node.arguments) {
					const value = argument.type === "SpreadElement" ? argument.argument : argument;
					if (recordProvenance(sourceCode(), value) === "untrusted") {
						context.report({ node, messageId: "untrustedAssign" });
						return;
					}
				}
			},
			AssignmentExpression(node) {
				const target = node.left;
				if (target.type !== "MemberExpression" || !target.computed) return;
				if (target.object.type !== "Identifier" || target.property.type !== "Identifier") return;
				if (!isEmptyObjectLiteralBinding(sourceCode(), target.object)) return;
				if (recordProvenance(sourceCode(), target.object) !== null) return;
				if (isIteratedEntryKey(sourceCode(), target.property))
					context.report({ node, messageId: "untrustedEntryKeyWrite" });
			},
			SpreadElement(node) {
				if (node.parent.type !== "ObjectExpression") return;
				if (recordProvenance(sourceCode(), node.argument) === "untrusted")
					context.report({ node, messageId: "untrustedSpread" });
			},
		};
	},
});
